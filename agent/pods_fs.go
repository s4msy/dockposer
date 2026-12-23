package main

// Dateizugriffe im Ordner eines anderen Benutzers.
//
// Läuft der Agent als root (rootful Pods), gehört der Quadlet-Ordner der
// rootless Pods weiterhin dem Benutzer. Der kann dort Symlinks anlegen — root
// läse oder überschriebe dann beliebige Dateien des Systems. Einzelne Prüfungen
// (O_NOFOLLOW, Lstat) lassen Lücken, weil sich auch die Ordner darüber
// austauschen lassen. Deshalb prüft der Kernel: Der Zugriff läuft mit den
// Dateirechten des Benutzers, root kann dort nicht mehr als er selbst.

import (
	"errors"
	"os"
	"os/user"
	"runtime"
	"strconv"
	"syscall"
	"unsafe"
)

var errFsUser = errors.New("Wechsel auf die Dateirechte des Pod-Benutzers fehlgeschlagen")

// fs führt fn mit den Dateirechten des Bereichs aus. Ohne Benutzerwechsel
// (Agent läuft schon als der Benutzer, oder rootful) läuft fn direkt.
//
// Die Rechte gelten pro Thread. Die Goroutine gibt ihren Thread bewusst nicht
// frei: Go beendet ihn dann, statt ihn mit fremden Rechten weiterzuverwenden.
// In fn keine Prozesse starten — dafür gibt es sc.run.
func (sc *podScope) fs(fn func()) error {
	if sc == nil || !sc.asUser {
		fn()
		return nil
	}
	done := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		if err := sc.dropThread(); err != nil {
			done <- err
			return
		}
		fn()
		done <- nil
	}()
	return <-done
}

func (sc *podScope) fsErr(fn func() error) error {
	var err error
	if e := sc.fs(func() { err = fn() }); e != nil {
		return e
	}
	return err
}

func (sc *podScope) dropThread() error {
	// Gruppen zuerst: danach fehlen womöglich die Rechte dafür
	groups := sc.groups
	if len(groups) == 0 {
		groups = []uint32{uint32(sc.gid)}
	}
	if _, _, e := syscall.RawSyscall(syscall.SYS_SETGROUPS, uintptr(len(groups)), uintptr(unsafe.Pointer(&groups[0])), 0); e != 0 {
		return errFsUser
	}
	// setfsuid/setfsgid melden keine Fehler, nur den alten Wert — also nachfragen
	for call, id := range map[uintptr]int{syscall.SYS_SETFSGID: sc.gid, syscall.SYS_SETFSUID: sc.uid} {
		syscall.RawSyscall(call, uintptr(id), 0, 0)
		if now, _, _ := syscall.RawSyscall(call, ^uintptr(0), 0, 0); int(now) != id {
			return errFsUser
		}
	}
	return nil
}

// repoScope: unter welchem Benutzer Git in root läuft. Pod-Repos gehören zu
// ihrem Bereich. Beim Stacks-Repo entscheidet der Besitzer des Ordners — als
// root verweigert Git ein Repo, das jemand anderem gehört.
func repoScope(root string) *podScope {
	if sc := scopeByDir(root); sc != nil {
		return sc
	}
	if os.Geteuid() != 0 {
		return nil
	}
	st, err := os.Stat(root)
	if err != nil {
		return nil
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok || sys.Uid == 0 {
		return nil
	}
	sc := &podScope{Name: "stacks", Dir: root, asUser: true, uid: int(sys.Uid), gid: int(sys.Gid), home: os.TempDir()}
	if u, err := user.LookupId(strconv.Itoa(sc.uid)); err == nil {
		sc.username, sc.home = u.Username, u.HomeDir
		sc.gid, _ = strconv.Atoi(u.Gid)
		if gids, err := u.GroupIds(); err == nil {
			for _, g := range gids {
				if n, err := strconv.Atoi(g); err == nil {
					sc.groups = append(sc.groups, uint32(n))
				}
			}
		}
	}
	return sc
}
