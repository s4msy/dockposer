package main

// Pods: Podman-Anwendungen, die als Quadlet-Dateien von systemd betrieben werden.
//
// Ein Pod ist ein Unterordner im Quadlet-Pfad des Benutzers (Standard
// ~/.config/containers/systemd) — dort, wo Podman und systemd ihn ohnehin
// erwarten. Der Stacks-Ordner bleibt Docker vorbehalten. Die Unterscheidung
// ergibt sich aus dem Ort, nicht aus dem Dateiinhalt.
//
// Rootless und rootful (siehe podScope), erst ab Podman 6.0. Ältere Versionen werden erkannt und
// abgelehnt, statt halb zu funktionieren.
//
// Gegenüber dem Core sehen Pods aus wie Stacks: gleiche Listen-, ps-, Stats-
// und Event-Formate. Dadurch greifen Statusanzeige, Alarmregeln und die
// Unterdrückung eigener Aktionen ohne Sonderwege.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const minPodmanMajor = 6

// podScope: ein Quadlet-Bereich mit eigenem systemd und eigenem Podman.
//
//   - "user": rootless — ~/.config/containers/systemd, `systemctl --user`.
//     Läuft der Agent selbst als dieser Benutzer, direkt; läuft er als root
//     (DOCKPOSER_PODS_USER), wechselt er für jeden Befehl in den Benutzer.
//   - "root": rootful — /etc/containers/systemd, System-systemd. Nur wenn der
//     Agent als root läuft.
//
// Beide Bereiche sind vollständig getrennt (eigene Container, Images,
// Volumes, Timer, Git-Repos) — Podman sieht sie auch so.
type podScope struct {
	Name    string // "user" | "root"
	Dir     string
	Enabled bool
	Problem string
	Version string
	// Nur wenn der Agent als root läuft und für einen Benutzer arbeitet
	asUser   bool
	uid, gid int
	groups   []uint32
	username string
	home     string
}

var (
	podScopes     []*podScope
	podsEnabled   bool   // mindestens ein Bereich aktiv
	podmanVersion string // vom ersten aktiven Bereich
	podLocks      sync.Map
)

// dockerEnabled: Ohne Stacks-Ordner ist der Host ein reiner Podman-Host. Dann
// fragt der Agent Docker gar nicht erst — sonst meldete der Neustart-Schutz
// dauerhaft „Docker läuft nicht", und auf Fedora mit podman-docker würde der
// `docker`-Befehl stillschweigend Podman ansprechen.
func dockerEnabled() bool { return stacksDir != "" }

func scopeByName(name string) *podScope {
	for _, sc := range podScopes {
		if sc.Name == name && sc.Enabled {
			return sc
		}
	}
	return nil
}

// Bereich aus ?scope= — ohne Angabe der rootless-Bereich (alte Cores), sonst root.
func scopeFromRequest(r *http.Request) *podScope {
	if name := r.URL.Query().Get("scope"); name != "" {
		return scopeByName(name)
	}
	if sc := scopeByName("user"); sc != nil {
		return sc
	}
	return scopeByName("root")
}

// Bereich zu einem Pfad — für Git, das nur den Repo-Pfad kennt.
func scopeByDir(dir string) *podScope {
	for _, sc := range podScopes {
		if sc.Enabled && sc.Dir == dir {
			return sc
		}
	}
	return nil
}

func (sc *podScope) cmd(ctx context.Context, name string, args ...string) *exec.Cmd {
	c := exec.CommandContext(ctx, name, args...)
	if sc != nil && sc.asUser {
		c.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{
			Uid: uint32(sc.uid), Gid: uint32(sc.gid), Groups: sc.groups,
		}}
		runtime := fmt.Sprintf("/run/user/%d", sc.uid)
		c.Env = append(os.Environ(),
			"HOME="+sc.home, "USER="+sc.username, "LOGNAME="+sc.username,
			"XDG_RUNTIME_DIR="+runtime,
			"DBUS_SESSION_BUS_ADDRESS=unix:path="+runtime+"/bus",
		)
		// rootless Podman stolpert über ein Arbeitsverzeichnis, das der
		// Benutzer nicht lesen darf (/root)
		c.Dir = sc.home
	}
	return c
}

func (sc *podScope) run(ctx context.Context, dir string, timeout time.Duration, name string, args ...string) (string, error) {
	c, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := sc.cmd(c, name, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	var buf bytes.Buffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	err := cmd.Run()
	return buf.String(), err
}

// Nur stdout — für JSON-Ausgaben. Podman schreibt Warnungen (z. B. zur
// cgroup) auf stderr; mitgemischt wäre das JSON unlesbar.
func (sc *podScope) output(ctx context.Context, timeout time.Duration, name string, args ...string) (string, error) {
	c, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := sc.cmd(c, name, args...)
	var out, errb bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errb
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(errb.String())
		if msg == "" {
			msg = err.Error()
		}
		return out.String(), fmt.Errorf("%s", lastLine(msg))
	}
	return out.String(), nil
}

func lastLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.LastIndexByte(s, '\n'); i >= 0 {
		return s[i+1:]
	}
	return s
}

// systemctl mit dem passenden Manager: --user für rootless, System für root
func (sc *podScope) systemctl(args ...string) []string {
	if sc.Name == "root" {
		return args
	}
	return append([]string{"--user"}, args...)
}

func (sc *podScope) systemctlCmd() string {
	if sc.Name == "root" {
		return "systemctl"
	}
	return "systemctl --user"
}

func initPods() {
	if os.Geteuid() != 0 {
		// Klassisch: Agent läuft als der Pod-Benutzer
		dir := os.Getenv("DOCKPOSER_PODS")
		if dir == "" {
			return
		}
		addScope(&podScope{Name: "user", Dir: dir})
		return
	}
	// Agent als root: rootful-Bereich, optional ein rootless-Benutzer
	if name := os.Getenv("DOCKPOSER_PODS_USER"); name != "" {
		sc := &podScope{Name: "user", asUser: true}
		u, err := user.Lookup(name)
		if err != nil {
			sc.Problem = "Benutzer " + name + " nicht gefunden"
			podScopes = append(podScopes, sc)
		} else {
			sc.uid, _ = strconv.Atoi(u.Uid)
			sc.gid, _ = strconv.Atoi(u.Gid)
			sc.username, sc.home = u.Username, u.HomeDir
			if gids, err := u.GroupIds(); err == nil {
				for _, g := range gids {
					if n, err := strconv.Atoi(g); err == nil {
						sc.groups = append(sc.groups, uint32(n))
					}
				}
			}
			sc.Dir = os.Getenv("DOCKPOSER_PODS")
			if sc.Dir == "" {
				sc.Dir = filepath.Join(u.HomeDir, ".config/containers/systemd")
			}
			addScope(sc)
		}
	}
	if dir := os.Getenv("DOCKPOSER_PODS_ROOT"); dir != "" && dir != "off" {
		addScope(&podScope{Name: "root", Dir: dir})
	} else if os.Getenv("DOCKPOSER_PODS") != "" && os.Getenv("DOCKPOSER_PODS_USER") == "" {
		podScopes = append(podScopes, &podScope{Name: "user", Dir: os.Getenv("DOCKPOSER_PODS"),
			Problem: "Agent läuft als root — für rootless DOCKPOSER_PODS_USER setzen (Installer: --pods-user)"})
	}
}

func addScope(sc *podScope) {
	podScopes = append(podScopes, sc)
	if abs, err := filepath.Abs(sc.Dir); err == nil {
		sc.Dir = abs
	}
	ctx := context.Background()
	out, err := sc.output(ctx, 10*time.Second, "podman", "version", "--format", "{{.Client.Version}}")
	if err != nil {
		sc.Problem = "podman nicht gefunden oder nicht ausführbar: " + err.Error()
		return
	}
	sc.Version = strings.TrimSpace(out)
	if major := leadingInt(sc.Version); major < minPodmanMajor {
		sc.Problem = fmt.Sprintf("Podman %s wird nicht unterstützt (ab %d.0)", sc.Version, minPodmanMajor)
		return
	}
	if out, err := sc.run(ctx, "", 10*time.Second, "systemctl", sc.systemctl("show-environment")...); err != nil {
		if sc.Name == "user" {
			sc.Problem = "keine systemd-Benutzersitzung erreichbar (loginctl enable-linger?): " + firstLine(out)
		} else {
			sc.Problem = "systemd nicht erreichbar: " + firstLine(out)
		}
		return
	}
	if err := sc.fsErr(func() error { return os.MkdirAll(sc.Dir, 0o755) }); err != nil {
		sc.Problem = "Pods-Ordner nicht anlegbar: " + err.Error()
		return
	}
	sc.Enabled = true
	podsEnabled = true
	if podmanVersion == "" {
		podmanVersion = sc.Version
	}
}

// Zusammenfassung für Health/Logs, wenn kein Bereich läuft
func podsProblemText() string {
	var ps []string
	for _, sc := range podScopes {
		if sc.Problem != "" {
			ps = append(ps, sc.Name+": "+sc.Problem)
		}
	}
	return strings.Join(ps, "; ")
}

func leadingInt(s string) int {
	end := 0
	for end < len(s) && s[end] >= '0' && s[end] <= '9' {
		end++
	}
	n, _ := strconv.Atoi(s[:end])
	return n
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}

// ── Quadlet-Dateien lesen ─────────────────────────────────────────────────

type podDef struct {
	Scope      *podScope
	Name       string
	Dir        string
	PodUnit    string   // z. B. paperless-pod.service, leer ohne .pod-Datei
	Containers []string // Units der Container, z. B. web.service
	Files      []string
}

// Dienstname, den Quadlet aus einer Datei erzeugt: x.container → x.service,
// x.pod → x-pod.service. `ServiceName=` überschreibt beides.
func quadletServiceName(path string) string {
	base := filepath.Base(path)
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	if f, err := os.Open(path); err == nil {
		defer f.Close()
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if v, ok := strings.CutPrefix(line, "ServiceName="); ok && strings.TrimSpace(v) != "" {
				return strings.TrimSuffix(strings.TrimSpace(v), ".service") + ".service"
			}
		}
	}
	// Quadlet hängt bei allem außer .container die Art an: x.pod → x-pod.service
	switch ext {
	case ".pod", ".volume", ".network", ".image", ".build":
		return stem + "-" + strings.TrimPrefix(ext, ".") + ".service"
	}
	return stem + ".service"
}

func readPod(sc *podScope, name string) (def podDef, ok bool) {
	sc.fs(func() { def, ok = readPodFiles(sc, name) })
	return def, ok
}

func readPodFiles(sc *podScope, name string) (podDef, bool) {
	if sc == nil || !nameRe.MatchString(name) {
		return podDef{}, false
	}
	dir := filepath.Join(sc.Dir, name)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return podDef{}, false
	}
	def := podDef{Scope: sc, Name: name, Dir: dir}
	for _, e := range entries {
		if e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		path := filepath.Join(dir, e.Name())
		switch filepath.Ext(e.Name()) {
		case ".pod":
			def.PodUnit = quadletServiceName(path)
			def.Files = append(def.Files, e.Name())
		case ".container":
			def.Containers = append(def.Containers, quadletServiceName(path))
			def.Files = append(def.Files, e.Name())
		case ".network", ".volume", ".image", ".build", ".env":
			def.Files = append(def.Files, e.Name())
		}
	}
	if def.PodUnit == "" && len(def.Containers) == 0 {
		return podDef{}, false
	}
	sort.Strings(def.Containers)
	sort.Strings(def.Files)
	return def, true
}

func listPods(sc *podScope) (pods []podDef) {
	sc.fs(func() { pods = listPodFiles(sc) })
	return pods
}

func listPodFiles(sc *podScope) []podDef {
	if sc == nil {
		return nil
	}
	entries, err := os.ReadDir(sc.Dir)
	if err != nil {
		return nil
	}
	var pods []podDef
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		if def, ok := readPodFiles(sc, e.Name()); ok {
			pods = append(pods, def)
		}
	}
	return pods
}

// Unit → Pod-Name, für die Zuordnung von Events.
func unitIndex(sc *podScope) map[string]string {
	idx := map[string]string{}
	for _, p := range listPods(sc) {
		for _, u := range p.Containers {
			idx[u] = p.Name
		}
	}
	return idx
}

// Hash über alle Quadlet-Dateien — Gegenstück zum compose_hash der Stacks.
func hashPodFiles(def podDef) (hash string) {
	def.Scope.fs(func() { hash = hashFiles(def) })
	return hash
}

func hashFiles(def podDef) string {
	h := sha256.New()
	for _, f := range def.Files {
		b, err := os.ReadFile(filepath.Join(def.Dir, f))
		if err != nil {
			continue
		}
		fmt.Fprintf(h, "%s\x00%d\x00", f, len(b))
		h.Write(b)
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

// ── Laufzeit-Zustand ──────────────────────────────────────────────────────

type podmanContainer struct {
	ID      string            `json:"Id"`
	Names   []string          `json:"Names"`
	Labels  map[string]string `json:"Labels"`
	State   string            `json:"State"`
	Status  string            `json:"Status"`
	Image   string            `json:"Image"`
	ImageID string            `json:"ImageID"`
	IsInfra bool              `json:"IsInfra"`
}

// Vollständige JSON-Ausgabe statt Einzel-Templates: Seit Podman 6.0 liefert
// `{{json .Labels}}` key=value-Paare statt eines Objekts.
func podmanPs(ctx context.Context, sc *podScope) ([]podmanContainer, error) {
	out, err := sc.output(ctx, 15*time.Second, "podman", "ps", "--all", "--format", "json")
	if err != nil {
		return nil, fmt.Errorf("podman ps: %v", err)
	}
	var rows []podmanContainer
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &rows); err != nil {
		return nil, fmt.Errorf("podman ps: unlesbare Ausgabe: %w", err)
	}
	return rows, nil
}

// Health steht bei Podman nur im Status-Text („Up 3 minutes (healthy)").
func healthFromStatus(status string) string {
	for _, h := range []string{"unhealthy", "healthy", "starting"} {
		if strings.Contains(status, "("+h+")") {
			return h
		}
	}
	return ""
}

func containersOf(def podDef, all []podmanContainer) []podmanContainer {
	units := map[string]bool{}
	for _, u := range def.Containers {
		units[u] = true
	}
	var out []podmanContainer
	for _, c := range all {
		// Infra-Container des Pods tragen das Unit-Label des Pods — kein Dienst
		if c.IsInfra || !units[c.Labels["PODMAN_SYSTEMD_UNIT"]] {
			continue
		}
		out = append(out, c)
	}
	return out
}

func handlePods(w http.ResponseWriter, r *http.Request) {
	result := []stackInfo{}
	for _, sc := range podScopes {
		if !sc.Enabled {
			continue
		}
		all, err := podmanPs(r.Context(), sc)
		if err != nil {
			httpErr(w, 502, err.Error())
			return
		}
		for _, def := range listPods(sc) {
			info := stackInfo{Name: def.Name, Path: def.Dir, ComposeHash: hashPodFiles(def), ServicesTotal: len(def.Containers), Scope: sc.Name}
			for _, c := range containersOf(def, all) {
				if c.State == "running" {
					info.ServicesRunning++
					if healthFromStatus(c.Status) == "unhealthy" {
						info.ServicesUnhealthy++
					}
				}
			}
			switch {
			case info.ServicesTotal == 0:
				info.State = "unknown"
			case info.ServicesRunning == 0:
				info.State = "stopped"
			case info.ServicesRunning < info.ServicesTotal:
				info.State = "partial"
			case info.ServicesUnhealthy > 0:
				info.State = "unhealthy"
			default:
				info.State = "running"
			}
			result = append(result, info)
		}
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Name != result[j].Name {
			return result[i].Name < result[j].Name
		}
		return result[i].Scope > result[j].Scope // user vor root
	})
	writeJSON(w, result)
}

// Bereich aus der Anfrage, oder 404 mit Grund
func scopeOrFail(w http.ResponseWriter, r *http.Request) *podScope {
	sc := scopeFromRequest(r)
	if sc == nil {
		msg := "Pods sind auf diesem Server nicht aktiv"
		if r.URL.Query().Get("scope") != "" {
			msg = "Bereich „" + r.URL.Query().Get("scope") + "\" ist auf diesem Server nicht aktiv"
		}
		if p := podsProblemText(); p != "" {
			msg += " (" + p + ")"
		}
		httpErr(w, 404, msg)
	}
	return sc
}

func podFromRequest(w http.ResponseWriter, r *http.Request) (podDef, bool) {
	sc := scopeOrFail(w, r)
	if sc == nil {
		return podDef{}, false
	}
	def, ok := readPod(sc, r.PathValue("name"))
	if !ok {
		httpErr(w, 404, "Pod nicht gefunden")
		return podDef{}, false
	}
	return def, true
}

// Gleiches Format wie /v1/stacks/{name}/ps, damit die Detailseite beides kann.
func handlePodPs(w http.ResponseWriter, r *http.Request) {
	def, ok := podFromRequest(w, r)
	if !ok {
		return
	}
	all, err := podmanPs(r.Context(), def.Scope)
	if err != nil {
		httpErr(w, 502, err.Error())
		return
	}
	type psRow struct {
		ID      string `json:"ID"`
		Name    string `json:"Name"`
		Service string `json:"Service"`
		State   string `json:"State"`
		Health  string `json:"Health"`
		Status  string `json:"Status"`
	}
	rows := []psRow{}
	for _, c := range containersOf(def, all) {
		name := c.ID
		if len(c.Names) > 0 {
			name = c.Names[0]
		}
		rows = append(rows, psRow{
			ID:      c.ID,
			Name:    name,
			Service: strings.TrimSuffix(c.Labels["PODMAN_SYSTEMD_UNIT"], ".service"),
			State:   c.State,
			Health:  healthFromStatus(c.Status),
			Status:  c.Status,
		})
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Service < rows[j].Service })
	writeJSON(w, rows)
}

// Start/Stop/Neustart über systemd. Vorher daemon-reload, damit Änderungen an
// den Quadlet-Dateien (auch per SSH) in die erzeugten Units übernommen werden.
func podAction(verb string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		def, ok := podFromRequest(w, r)
		if !ok {
			return
		}
		mu, _ := podLocks.LoadOrStore(def.lockKey(), &sync.Mutex{})
		lock := mu.(*sync.Mutex)
		if !lock.TryLock() {
			httpErr(w, 409, "Auf diesem Pod läuft bereits eine Aktion")
			return
		}
		defer lock.Unlock()

		units := append([]string{}, def.Containers...)
		if def.PodUnit != "" {
			units = append([]string{def.PodUnit}, units...)
		}
		// wie bei Stacks: läuft weiter, auch wenn der Zuhörer geht
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 10*time.Minute)
		defer cancel()
		sctl := def.Scope.systemctlCmd()
		script := sctl + " daemon-reload && " + sctl + " " + verb + " " + strings.Join(quoteAll(units), " ") +
			" && echo '" + sctl + " " + verb + ": " + strings.Join(units, ", ") + " — ok'"
		cmd := def.Scope.cmd(ctx, "sh", "-c", script)
		streamSSE(w, cmd)
	}
}

func (d podDef) lockKey() string { return d.Scope.Name + "/" + d.Name }

func quoteAll(xs []string) []string {
	out := make([]string, len(xs))
	for i, x := range xs {
		out[i] = "'" + strings.ReplaceAll(x, "'", `'\''`) + "'"
	}
	return out
}

func handlePodLogs(w http.ResponseWriter, r *http.Request) {
	sc := scopeOrFail(w, r)
	if sc == nil {
		return
	}
	id := r.PathValue("id")
	if !nameRe.MatchString(id) {
		httpErr(w, 400, "ungültige Container-ID")
		return
	}
	tail := r.URL.Query().Get("tail")
	if tail == "" {
		tail = "200"
	}
	if _, err := strconv.Atoi(tail); err != nil {
		httpErr(w, 400, "ungültiger tail-Wert")
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	cmd := sc.cmd(ctx, "podman", "logs", "--tail", tail, "--follow", id)
	streamSSE(w, cmd)
}

// ── Stats ─────────────────────────────────────────────────────────────────

type statRow struct {
	Name     string `json:"Name"`
	CPUPerc  string `json:"CPUPerc"`
	MemPerc  string `json:"MemPerc"`
	MemUsage string `json:"MemUsage"`
}

func podmanStats(ctx context.Context) []statRow {
	var rows []statRow
	for _, sc := range podScopes {
		if sc.Enabled {
			rows = append(rows, podmanStatsIn(ctx, sc)...)
		}
	}
	return rows
}

func podmanStatsIn(ctx context.Context, sc *podScope) []statRow {
	out, err := sc.output(ctx, 20*time.Second, "podman", "stats", "--no-stream", "--format", "json")
	if err != nil {
		return nil
	}
	var raw []struct {
		Name       string `json:"name"`
		CPUPercent string `json:"cpu_percent"`
		MemPercent string `json:"mem_percent"`
		MemUsage   string `json:"mem_usage"`
	}
	if json.Unmarshal([]byte(strings.TrimSpace(out)), &raw) != nil {
		return nil
	}
	rows := make([]statRow, 0, len(raw))
	for _, s := range raw {
		rows = append(rows, statRow{Name: s.Name, CPUPerc: s.CPUPercent, MemPerc: s.MemPercent, MemUsage: s.MemUsage})
	}
	return rows
}

// ── Events ────────────────────────────────────────────────────────────────

type podmanEvent struct {
	Name         string            `json:"Name"`
	Status       string            `json:"Status"`
	Type         string            `json:"Type"`
	ExitCode     *int              `json:"ContainerExitCode"`
	HealthStatus string            `json:"health_status"`
	Attributes   map[string]string `json:"Attributes"`
}

// Übersetzt ein Podman-Event in das Docker-Format, das der Core versteht.
// Rückgabe: null bis zwei Zeilen (OOM wird bei Docker als eigenes Ereignis
// vor dem Exit gemeldet, bei Podman 6 als Attribut am Exit).
func normalizePodmanEvent(line string, units map[string]string) []string {
	var e podmanEvent
	if json.Unmarshal([]byte(line), &e) != nil || e.Type != "container" {
		return nil
	}
	unit := e.Attributes["PODMAN_SYSTEMD_UNIT"]
	if unit == "" || strings.HasSuffix(unit, "-pod.service") {
		return nil // nicht von Quadlet, oder Infra-Container
	}
	pod, ok := units[unit]
	if !ok {
		return nil // Quadlet außerhalb der Pods-Unterordner — nicht verwaltet
	}
	attrs := map[string]string{
		"name":                       e.Name,
		"com.docker.compose.project": pod, // gleicher Schlüssel wie bei Stacks
		"com.docker.compose.service": strings.TrimSuffix(unit, ".service"),
		"dockposer.runtime":          "podman",
	}
	emit := func(action string, extra map[string]string) string {
		a := map[string]string{}
		for k, v := range attrs {
			a[k] = v
		}
		for k, v := range extra {
			a[k] = v
		}
		b, _ := json.Marshal(map[string]any{"Action": action, "Type": "container", "Actor": map[string]any{"Attributes": a}})
		return string(b)
	}
	switch e.Status {
	case "died":
		code := 0
		if e.ExitCode != nil {
			code = *e.ExitCode
		}
		var out []string
		if strings.EqualFold(e.Attributes["OOMKilled"], "true") {
			out = append(out, emit("oom", nil))
		}
		return append(out, emit("die", map[string]string{"exitCode": strconv.Itoa(code)}))
	case "health_status":
		if e.HealthStatus == "" {
			return nil
		}
		return []string{emit("health_status: "+e.HealthStatus, nil)}
	case "start", "restart":
		return []string{emit(e.Status, nil)}
	}
	return nil
}

// Leitet Podman-Events normalisiert weiter, bis der Client geht. Podman hat
// keinen Daemon; endet der Befehl trotzdem, wird er neu gestartet.
func streamPodmanEvents(ctx context.Context, send func(string)) {
	var wg sync.WaitGroup
	for _, sc := range podScopes {
		if sc.Enabled {
			wg.Add(1)
			go func(sc *podScope) {
				defer wg.Done()
				streamPodmanEventsIn(ctx, sc, send)
			}(sc)
		}
	}
	wg.Wait()
}

func streamPodmanEventsIn(ctx context.Context, sc *podScope, send func(string)) {
	for ctx.Err() == nil {
		cmd := sc.cmd(ctx, "podman", "events", "--format", "json",
			"--filter", "type=container",
			"--filter", "event=died",
			"--filter", "event=start",
			"--filter", "event=restart",
			"--filter", "event=health_status")
		stdout, err := cmd.StdoutPipe()
		if err == nil && cmd.Start() == nil {
			units, loaded := unitIndex(sc), time.Now()
			lines := bufio.NewScanner(stdout)
			lines.Buffer(make([]byte, 64*1024), 1024*1024)
			for lines.Scan() {
				// Neue oder umbenannte Pods ohne Neustart des Agents erkennen
				if time.Since(loaded) > 30*time.Second {
					units, loaded = unitIndex(sc), time.Now()
				}
				for _, out := range normalizePodmanEvent(lines.Text(), units) {
					send("data: " + out + "\n\n")
				}
			}
			cmd.Wait()
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(2 * time.Second):
		}
	}
}
