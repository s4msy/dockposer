package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// Als root darf der Agent im Ordner des Benutzers nicht mehr können als dieser.
func TestFsAsUser(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("braucht root")
	}
	base := t.TempDir()
	for d := base; d != os.TempDir() && d != "/"; d = filepath.Dir(d) {
		os.Chmod(d, 0o755)
	}
	home := filepath.Join(base, "home")
	pod := filepath.Join(home, "web")
	os.MkdirAll(pod, 0o755)
	secret := filepath.Join(base, "secret")
	os.WriteFile(secret, []byte("geheim"), 0o640) // Gruppe root darf lesen
	os.WriteFile(filepath.Join(pod, "web.container"), []byte("[Container]\nImage=x\n"), 0o644)
	os.Symlink(secret, filepath.Join(pod, "x.env"))
	os.Symlink(base, filepath.Join(home, "raus"))
	os.Lchown(home, 4242, 4242)
	os.Lchown(pod, 4242, 4242)
	sc := &podScope{Name: "user", Dir: home, asUser: true, uid: 4242, gid: 4242}

	def, ok := readPod(sc, "web")
	if !ok {
		t.Fatal("Pod nicht lesbar")
	}
	files := currentPodFiles(def)
	if _, leaked := files["x.env"]; leaked || len(files) != 1 {
		t.Fatalf("fremde Datei gelesen: %v", files)
	}
	if err := writeAtomic(sc, filepath.Join(home, "raus", "neu.env"), []byte("x"), 0o600); err == nil {
		t.Fatal("außerhalb geschrieben")
	}
	neu := filepath.Join(pod, "neu.env")
	if err := writeAtomic(sc, neu, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	st, _ := os.Stat(neu)
	if st.Mode().Perm() != 0o600 || st.Sys().(*syscall.Stat_t).Uid != 4242 {
		t.Fatalf("Modus/Eigentümer falsch: %v", st.Mode())
	}
	// Danach arbeitet der Agent wieder mit vollen Rechten — auf jedem Thread
	for i := 0; i < 50; i++ {
		if _, err := os.ReadFile(secret); err != nil {
			t.Fatal("Rechte nicht zurück: ", err)
		}
	}
}
