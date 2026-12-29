package main

// Reste: was Stacks auf dem Server zurücklassen, sortiert nach Stack.
//
// Docker selbst kennt nur „unbenutzt". Das reicht nicht: Das Volume eines
// gestoppten Stacks ist unbenutzt und trotzdem wichtig. Hier gilt deshalb nur
// als Rest, was kein Container benutzt UND was in keiner Compose-Datei mehr
// steht. Lässt sich eine Compose-Datei nicht auswerten, wird für diesen Stack
// nichts gemeldet — im Zweifel lieber ein Rest zu viel auf der Platte.
//
// Gelöscht wird nur, was die Prüfung unmittelbar vor dem Löschen noch einmal
// als Rest erkennt. Ordner werden angezeigt, aber nie gelöscht.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

type leftImage struct {
	ID      string   `json:"id"`
	Name    string   `json:"name,omitempty"`    // Tag oder Repository, falls noch bekannt
	Tagged  bool     `json:"tagged"`            // hat noch einen Tag
	Digests []string `json:"digests,omitempty"` // zum Abgleich mit der Update-Historie
	Stacks  []string `json:"stacks"`
	Bytes   int64    `json:"bytes"`
	Created int64    `json:"created"`
	refs    []string
}

type leftContainer struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Service string `json:"service"`
	Stack   string `json:"stack"`
	State   string `json:"state"`
}

type leftVolume struct {
	Name      string `json:"name"`
	Anonymous bool   `json:"anonymous"`
	Stack     string `json:"stack,omitempty"`
	Project   string `json:"project,omitempty"` // Projekt ohne Stack im Stacks-Pfad
	Bytes     *int64 `json:"bytes"`             // null = unbekannt
	Created   string `json:"created,omitempty"`
}

type leftFolder struct {
	Stack   string `json:"stack"`
	Name    string `json:"name"`
	Bytes   int64  `json:"bytes"`
	Partial bool   `json:"partial"` // nicht alles lesbar oder Zeit abgelaufen
}

// owners: was gerade in Benutzung ist und wem es gehört. Nach einem Update
// vergisst Docker das (siehe unten) — der Core merkt es sich.
type owners struct {
	Images  map[string][]string `json:"images"`
	Volumes map[string]string   `json:"volumes"` // nur Volumes ohne Namen
}

type leftovers struct {
	Images     []leftImage     `json:"images"`
	Containers []leftContainer `json:"containers"`
	Volumes    []leftVolume    `json:"volumes"`
	Folders    []leftFolder    `json:"folders"`
	Unchecked  []string        `json:"unchecked"` // Stacks mit ungültiger Compose-Datei
	Owners     owners          `json:"owners"`
}

// Antwort für den ganzen Server: Docker obenauf, Podman je Bereich
type serverLeftovers struct {
	leftovers
	Pods []podLeftovers `json:"pods"`
}

// ── Docker-API ──
// Direkt über den Socket statt über die CLI: `docker system df -v` misst immer
// auch ALLE Volumes und Container. Das kann auf vollen Platten Minuten dauern.

type apiContainer struct {
	ID      string            `json:"Id"`
	Names   []string          `json:"Names"`
	ImageID string            `json:"ImageID"`
	Labels  map[string]string `json:"Labels"`
	State   string            `json:"State"`
	Mounts  []struct {
		Type   string `json:"Type"`
		Name   string `json:"Name"`
		Source string `json:"Source"`
	} `json:"Mounts"`
}

type apiImage struct {
	ID          string            `json:"Id"`
	RepoTags    []string          `json:"RepoTags"`
	RepoDigests []string          `json:"RepoDigests"`
	Labels      map[string]string `json:"Labels"`
	Created     int64             `json:"Created"`
	Size        int64             `json:"Size"`
	SharedSize  int64             `json:"SharedSize"`
}

type apiVolume struct {
	Name      string            `json:"Name"`
	Labels    map[string]string `json:"Labels"`
	CreatedAt string            `json:"CreatedAt"`
	UsageData *struct {
		Size int64 `json:"Size"`
	} `json:"UsageData"`
}

func dockerSocket() string {
	if h := os.Getenv("DOCKER_HOST"); strings.HasPrefix(h, "unix://") {
		return strings.TrimPrefix(h, "unix://")
	}
	return "/var/run/docker.sock"
}

var dockerHTTP = &http.Client{Transport: &http.Transport{
	DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", dockerSocket())
	},
}}

func dockerAPI(ctx context.Context, method, path string, timeout time.Duration, into any) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, "http://docker"+path, nil)
	if err != nil {
		return err
	}
	res, err := dockerHTTP.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		return err
	}
	if res.StatusCode >= 400 {
		var e struct {
			Message string `json:"message"`
		}
		json.Unmarshal(body, &e)
		return &dockerError{res.StatusCode, e.Message}
	}
	if into == nil {
		return nil
	}
	return json.Unmarshal(body, into)
}

type dockerError struct {
	status int
	msg    string
}

func (e *dockerError) Error() string { return e.msg }

// Ab API 1.52 liefert /system/df ein anderes Format — die Version davor
// festnageln, sofern der Server so neu ist.
func dfPath(ctx context.Context, kind string) string {
	var v struct {
		APIVersion string `json:"ApiVersion"`
	}
	prefix := ""
	if dockerAPI(ctx, "GET", "/version", 10*time.Second, &v) == nil {
		var major, minor int
		if n, _ := fmt.Sscanf(v.APIVersion, "%d.%d", &major, &minor); n == 2 && (major > 1 || minor > 47) {
			prefix = "/v1.47"
		}
	}
	return prefix + "/system/df?type=" + kind
}

// ── Was die Compose-Dateien verlangen ──

type stackConfig struct {
	Name     string // Ordner = Stack
	Dir      string
	Project  string
	OK       bool // Compose-Datei ließ sich auswerten
	Services map[string]bool
	Images   []string // wie in der Datei
	Volumes  map[string]bool
	Binds    []string
	Raw      string // alle YAML-Dateien und .env des Ordners
}

func loadStackConfig(ctx context.Context, name string) stackConfig {
	dir := filepath.Join(stacksDir, name)
	sc := stackConfig{Name: name, Dir: dir, Project: projectNameFor(name), Services: map[string]bool{}, Volumes: map[string]bool{}}
	if entries, err := os.ReadDir(dir); err == nil {
		for _, e := range entries {
			ext := filepath.Ext(e.Name())
			if e.IsDir() || (ext != ".yml" && ext != ".yaml" && e.Name() != ".env") {
				continue
			}
			if b, err := os.ReadFile(filepath.Join(dir, e.Name())); err == nil {
				sc.Raw += string(b) + "\n"
			}
		}
	}

	// Mit stackFiles statt der Suche von Compose. Ein Rollback hält ein altes
	// Image per Zusatzdatei fest, auch das ist dann kein Rest.
	args := []string{"compose"}
	for _, f := range stackFiles(dir) {
		args = append(args, "-f", f)
	}
	if fileExists(filepath.Join(dir, rollbackFile)) {
		args = append(args, "-f", rollbackFile)
	}
	args = append(args, "--profile", "*", "config", "--format", "json")
	c, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(c, "docker", args...)
	cmd.Dir = dir
	out, err := cmd.Output() // nur stdout: Warnungen stünden sonst mitten im JSON
	if err != nil {
		return sc
	}
	var cfg struct {
		Name     string `json:"name"`
		Services map[string]struct {
			Image string `json:"image"`
			Build *struct {
				Context string `json:"context"`
			} `json:"build"`
			Volumes []struct {
				Type   string `json:"type"`
				Source string `json:"source"`
			} `json:"volumes"`
		} `json:"services"`
		Volumes map[string]struct {
			Name string `json:"name"`
		} `json:"volumes"`
	}
	if json.Unmarshal(out, &cfg) != nil {
		return sc
	}
	sc.OK = true
	if cfg.Name != "" {
		sc.Project = cfg.Name
	}
	for service, s := range cfg.Services {
		sc.Services[service] = true
		if s.Image != "" {
			sc.Images = append(sc.Images, s.Image)
		} else {
			sc.Images = append(sc.Images, sc.Project+"-"+service)
		}
		if s.Build != nil {
			sc.Binds = append(sc.Binds, s.Build.Context)
		}
		for _, v := range s.Volumes {
			if v.Type == "bind" {
				sc.Binds = append(sc.Binds, v.Source)
			}
		}
	}
	for key, v := range cfg.Volumes {
		if v.Name == "" {
			v.Name = sc.Project + "_" + key
		}
		sc.Volumes[v.Name] = true
	}
	return sc
}

var volumesSection = regexp.MustCompile(`(?m)^volumes:.*(?:\n(?:[ \t].*|#.*|[ \t]*))*`)

// Compose lässt deklarierte Volumes weg, die gerade kein Dienst nutzt (etwa
// weil er auskommentiert ist). Stehen sie noch in der Datei, sind sie kein Rest.
func (sc stackConfig) declares(key string) bool {
	if key == "" {
		return false
	}
	word := regexp.MustCompile(`(^|[^\w.-])` + regexp.QuoteMeta(key) + `($|[^\w.-])`)
	for _, section := range volumesSection.FindAllString(sc.Raw, -1) {
		if word.MatchString(section) {
			return true
		}
	}
	return false
}

func loadStackConfigs(ctx context.Context) []stackConfig {
	names := stackNames()
	out := make([]stackConfig, len(names))
	slots := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for i, n := range names {
		wg.Add(1)
		go func() {
			defer wg.Done()
			slots <- struct{}{}
			defer func() { <-slots }()
			out[i] = loadStackConfig(ctx, n)
		}()
	}
	wg.Wait()
	return out
}

// ── Image-Namen ──

// shortRef: einheitliche Schreibweise, „docker.io/library/redis:7" → „redis:7"
func shortRef(ref string) string {
	for _, p := range []string{"index.docker.io/", "docker.io/", "library/"} {
		ref = strings.TrimPrefix(ref, p)
	}
	return ref
}

// repoOf: Name ohne Tag und Digest
func repoOf(ref string) string {
	ref, _, _ = strings.Cut(shortRef(ref), "@")
	if i := strings.LastIndex(ref, ":"); i > strings.LastIndex(ref, "/") {
		ref = ref[:i]
	}
	return ref
}

// matches: Meint ref (aus der Compose-Datei) dieses Image?
func (im apiImage) matches(ref string) bool {
	if strings.HasPrefix(ref, "sha256:") {
		return ref == im.ID
	}
	if _, digest, ok := strings.Cut(ref, "@"); ok {
		if digest == im.ID {
			return true
		}
		for _, d := range im.RepoDigests {
			if strings.HasSuffix(d, "@"+digest) {
				return true
			}
		}
		return false
	}
	ref = shortRef(ref)
	if repoOf(ref) == ref {
		ref += ":latest"
	}
	for _, t := range im.RepoTags {
		if shortRef(t) == ref {
			return true
		}
	}
	return false
}

func realTags(im apiImage) []string {
	var tags []string
	for _, t := range im.RepoTags {
		if t != "" && !strings.Contains(t, "<none>") {
			tags = append(tags, t)
		}
	}
	return tags
}

// ── Auswertung (ohne Docker testbar) ──

func findLeftovers(stacks []stackConfig, cs []apiContainer, images []apiImage, volumes []apiVolume) leftovers {
	l := emptyLeftovers()
	byProject := map[string]*stackConfig{}
	byDir := map[string]*stackConfig{}
	for i := range stacks {
		s := &stacks[i]
		byProject[s.Project] = s
		byDir[s.Dir] = s
		if !s.OK {
			l.Unchecked = append(l.Unchecked, s.Name)
		}
	}

	// Container
	usedImages := map[string]bool{}
	usedVolumes := map[string]bool{}
	elsewhere := map[string]bool{} // Projekte, die außerhalb des Stacks-Pfads leben
	for _, c := range cs {
		usedImages[c.ImageID] = true
		project := c.Labels["com.docker.compose.project"]
		s := byProject[project]
		if dir := c.Labels["com.docker.compose.project.working_dir"]; dir != "" {
			s = byDir[filepath.Clean(dir)] // nil: läuft aus einem anderen Ordner
		}
		for _, m := range c.Mounts {
			if m.Type == "volume" {
				usedVolumes[m.Name] = true
				if s != nil && anonVolume.MatchString(m.Name) {
					l.Owners.Volumes[m.Name] = s.Name
				}
			}
		}
		if s == nil {
			if project != "" {
				elsewhere[project] = true
			}
			continue
		}
		l.Owners.Images[c.ImageID] = addOnce(l.Owners.Images[c.ImageID], s.Name)
		service := c.Labels["com.docker.compose.service"]
		oneoff := strings.EqualFold(c.Labels["com.docker.compose.oneoff"], "true")
		if !s.OK || service == "" || (s.Services[service] && !oneoff) || (oneoff && c.State == "running") {
			continue
		}
		name := c.ID
		if len(c.Names) > 0 {
			name = strings.TrimPrefix(c.Names[0], "/")
		}
		l.Containers = append(l.Containers, leftContainer{ID: c.ID, Name: name, Service: service, Stack: s.Name, State: c.State})
	}

	// Images
	for _, im := range images {
		if usedImages[im.ID] {
			continue
		}
		tags := realTags(im)
		repos := map[string]bool{}
		for _, r := range append(append([]string{}, tags...), im.RepoDigests...) {
			if r := repoOf(r); r != "" && r != "<none>" {
				repos[r] = true
			}
		}
		left := leftImage{ID: im.ID, Tagged: len(tags) > 0, Digests: im.RepoDigests, Stacks: []string{}, Created: im.Created, Bytes: im.Size}
		if im.SharedSize > 0 {
			left.Bytes -= im.SharedSize // der Rest gehört auch anderen Images und bleibt
		}
		needed := false
		for _, s := range stacks {
			if !s.OK {
				for r := range repos {
					needed = needed || strings.Contains(s.Raw, r)
				}
				continue
			}
			for _, ref := range s.Images {
				if im.matches(ref) {
					needed = true
				} else if repos[repoOf(ref)] {
					left.Stacks = addOnce(left.Stacks, s.Name)
				}
			}
		}
		if needed {
			continue
		}
		// Selbst gebaute Images tragen den Projektnamen
		if s := byProject[im.Labels["com.docker.compose.project"]]; s != nil && len(left.Stacks) == 0 {
			left.Stacks = append(left.Stacks, s.Name)
		}
		switch {
		case len(tags) > 0:
			left.Name, left.refs = strings.Join(tags, ", "), tags
		case len(im.RepoDigests) > 0:
			left.Name, left.refs = repoOf(im.RepoDigests[0]), im.RepoDigests
		default:
			left.refs = []string{im.ID}
		}
		l.Images = append(l.Images, left)
	}

	// Volumes
	for _, v := range volumes {
		if usedVolumes[v.Name] {
			continue
		}
		project := v.Labels["com.docker.compose.project"]
		if elsewhere[project] && byProject[project] == nil {
			continue // dessen Compose-Datei kennen wir nicht
		}
		left := leftVolume{Name: v.Name, Anonymous: anonVolume.MatchString(v.Name), Created: v.CreatedAt}
		keep := false
		for _, s := range stacks {
			keep = keep || s.Volumes[v.Name] || s.declares(v.Name) || (!s.OK && strings.Contains(s.Raw, v.Name))
		}
		if s := byProject[project]; s != nil && project != "" {
			left.Stack = s.Name
			keep = keep || !s.OK || s.declares(v.Labels["com.docker.compose.volume"])
		} else {
			left.Project = project
		}
		if !keep {
			l.Volumes = append(l.Volumes, left)
		}
	}
	return l
}

func addOnce(list []string, s string) []string {
	for _, x := range list {
		if x == s {
			return list
		}
	}
	return append(list, s)
}

func scanLeftovers(ctx context.Context) (leftovers, []stackConfig, []apiContainer, error) {
	var cs []apiContainer
	var images []apiImage
	var vols struct {
		Volumes []apiVolume `json:"Volumes"`
	}
	// Reihenfolge zählt: erst die Bestände, dann die Dateien, zuletzt die
	// Container — was dazwischen neu startet, gilt so als benutzt.
	if err := dockerAPI(ctx, "GET", "/images/json?shared-size=1", 2*time.Minute, &images); err != nil {
		return leftovers{}, nil, nil, err
	}
	if err := dockerAPI(ctx, "GET", "/volumes", 30*time.Second, &vols); err != nil {
		return leftovers{}, nil, nil, err
	}
	stacks := loadStackConfigs(ctx)
	if err := dockerAPI(ctx, "GET", "/containers/json?all=1", 30*time.Second, &cs); err != nil {
		return leftovers{}, nil, nil, err
	}
	return findLeftovers(stacks, cs, images, vols.Volumes), stacks, cs, nil
}

func volumeSizes(ctx context.Context) map[string]int64 {
	var df struct {
		Volumes []apiVolume `json:"Volumes"`
	}
	sizes := map[string]int64{}
	if dockerAPI(ctx, "GET", dfPath(ctx, "volume"), 4*time.Minute, &df) != nil {
		return sizes
	}
	for _, v := range df.Volumes {
		if v.UsageData != nil && v.UsageData.Size >= 0 {
			sizes[v.Name] = v.UsageData.Size
		}
	}
	return sizes
}

// ── Ordner ──

// oldFolders: Unterordner eines Stacks, die weder ein Container noch die
// Compose-Datei benutzt — typisch der alte Datenordner nach einem
// Datenbank-Upgrade.
func oldFolders(s stackConfig, binds []string) []string {
	if !s.OK {
		return nil
	}
	entries, err := os.ReadDir(s.Dir)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		path := filepath.Join(s.Dir, e.Name())
		used := regexp.MustCompile(`[./}]/` + regexp.QuoteMeta(e.Name()) + `($|[/:"'\s,\]}])|` +
			regexp.QuoteMeta(path) + `($|[^\w.-])|(?m)(^|[\s"'=\[,])` + regexp.QuoteMeta(e.Name()) + `/`).MatchString(s.Raw)
		for _, b := range binds {
			b = filepath.Clean(b)
			used = used || within(b, path) || within(path, b)
		}
		if !used {
			out = append(out, e.Name())
		}
	}
	return out
}

func within(p, dir string) bool {
	return p == dir || strings.HasPrefix(p, strings.TrimSuffix(dir, "/")+"/")
}

func folderSize(ctx context.Context, dir string) (size int64, partial bool) {
	filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			partial = true
			return filepath.SkipAll
		}
		if err != nil {
			partial = true // z. B. Datenbank-Ordner, der dem Container-Benutzer gehört
			return nil
		}
		if d.Type().IsRegular() {
			if info, err := d.Info(); err == nil {
				size += info.Size()
			}
		}
		return nil
	})
	return
}

const minFolder = 1_000_000 // kleinere Ordner sind den Hinweis nicht wert

// ── Endpunkte ──

// GET /v1/leftovers
func handleLeftovers(w http.ResponseWriter, r *http.Request) {
	res := serverLeftovers{leftovers: emptyLeftovers(), Pods: []podLeftovers{}}
	if dockerEnabled() {
		l, err := dockerLeftovers(r.Context())
		if err != nil {
			httpErr(w, 502, "Docker antwortet nicht: "+err.Error())
			return
		}
		res.leftovers = l
	}
	for _, sc := range enabledScopes() {
		res.Pods = append(res.Pods, podLeftoversReport(r.Context(), sc))
	}
	writeJSON(w, res)
}

func dockerLeftovers(ctx context.Context) (leftovers, error) {
	l, stacks, cs, err := scanLeftovers(ctx)
	if err != nil {
		return l, err
	}
	if len(l.Volumes) > 0 {
		sizes := volumeSizes(ctx)
		for i := range l.Volumes {
			if n, ok := sizes[l.Volumes[i].Name]; ok {
				l.Volumes[i].Bytes = &n
			}
		}
	}

	var binds []string
	for _, c := range cs {
		for _, m := range c.Mounts {
			if m.Type == "bind" {
				binds = append(binds, m.Source)
			}
		}
	}
	for _, s := range stacks {
		binds = append(binds, s.Binds...)
	}
	fctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	for _, s := range stacks {
		for _, name := range oldFolders(s, binds) {
			size, partial := folderSize(fctx, filepath.Join(s.Dir, name))
			if size >= minFolder || partial {
				l.Folders = append(l.Folders, leftFolder{Stack: s.Name, Name: name, Bytes: size, Partial: partial})
			}
		}
	}
	sort.Slice(l.Images, func(i, j int) bool { return l.Images[i].Created > l.Images[j].Created })
	return l, nil
}

// GET /v1/owners — nur die Zuordnung, ohne etwas zu messen
func handleOwners(w http.ResponseWriter, r *http.Request) {
	type podOwnersOf struct {
		Scope string `json:"scope"`
		owners
	}
	res := struct {
		owners
		Pods []podOwnersOf `json:"pods"`
	}{emptyLeftovers().Owners, []podOwnersOf{}}
	if dockerEnabled() {
		var cs []apiContainer
		if err := dockerAPI(r.Context(), "GET", "/containers/json?all=1", 30*time.Second, &cs); err != nil {
			httpErr(w, 502, "Docker antwortet nicht: "+err.Error())
			return
		}
		var stacks []stackConfig
		for _, n := range stackNames() {
			stacks = append(stacks, stackConfig{Name: n, Dir: filepath.Join(stacksDir, n), Project: projectNameFor(n)})
		}
		res.owners = findLeftovers(stacks, cs, nil, nil).Owners
	}
	for _, sc := range enabledScopes() {
		if cs, err := podmanAllMounts(r.Context(), sc); err == nil {
			pods, _ := readPodSources(sc)
			res.Pods = append(res.Pods, podOwnersOf{sc.Name, podOwners(pods, cs)})
		}
	}
	writeJSON(w, res)
}

// GET /v1/stacks/{name}/volumes — für die Frage beim Löschen eines Stacks
func handleStackVolumes(w http.ResponseWriter, r *http.Request) {
	dir, ok := stackDir(w, r)
	if !ok {
		return
	}
	s := loadStackConfig(r.Context(), filepath.Base(dir))
	var vols struct {
		Volumes []apiVolume `json:"Volumes"`
	}
	if err := dockerAPI(r.Context(), "GET", "/volumes", 30*time.Second, &vols); err != nil {
		httpErr(w, 502, "Docker antwortet nicht: "+err.Error())
		return
	}
	out := []leftVolume{}
	for _, v := range vols.Volumes {
		if v.Labels["com.docker.compose.project"] == s.Project {
			out = append(out, leftVolume{Name: v.Name, Stack: s.Name, Created: v.CreatedAt})
		}
	}
	if len(out) > 0 {
		sizes := volumeSizes(r.Context())
		for i := range out {
			if n, ok := sizes[out[i].Name]; ok {
				out[i].Bytes = &n
			}
		}
	}
	writeJSON(w, out)
}

type leftFailure struct {
	Name  string `json:"name"`
	Error string `json:"error"`
}

type leftRequest struct {
	Images     []string `json:"images"`
	Containers []string `json:"containers"`
	Volumes    []string `json:"volumes"`
}

type leftResult struct {
	Removed int           `json:"removed"`
	Bytes   int64         `json:"bytes"` // nur Images
	Failed  []leftFailure `json:"failed"`
}

var errLeftGone error = &dockerError{409, "wird inzwischen benutzt oder ist schon weg"}

func (res *leftResult) add(name string, err error) bool {
	if err != nil {
		res.Failed = append(res.Failed, leftFailure{name, err.Error()})
		return false
	}
	res.Removed++
	return true
}

// POST /v1/leftovers/delete {images: [ID], containers: [ID], volumes: [Name]}
func handleLeftoversDelete(w http.ResponseWriter, r *http.Request) {
	var req leftRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		httpErr(w, 400, "ungültige Anfrage")
		return
	}
	// Angefangenes zu Ende bringen, auch wenn der Browser weg ist
	ctx := context.WithoutCancel(r.Context())
	l, _, _, err := scanLeftovers(ctx)
	if err != nil {
		httpErr(w, 502, "Docker antwortet nicht: "+err.Error())
		return
	}
	res := leftResult{Failed: []leftFailure{}}
	done, errGone := res.add, errLeftGone

	containers := map[string]leftContainer{}
	for _, c := range l.Containers {
		containers[c.ID] = c
	}
	for _, id := range req.Containers {
		c, ok := containers[id]
		if !ok {
			done(id, errGone)
			continue
		}
		if c.State == "running" { // geordnet beenden statt abschießen
			dockerAPI(ctx, "POST", "/containers/"+url.PathEscape(id)+"/stop", 2*time.Minute, nil)
		}
		done(c.Name, dockerAPI(ctx, "DELETE", "/containers/"+url.PathEscape(id)+"?force=1", time.Minute, nil))
	}

	images := map[string]leftImage{}
	for _, im := range l.Images {
		images[im.ID] = im
	}
	for _, id := range req.Images {
		im, ok := images[id]
		if !ok {
			done(id, errGone)
			continue
		}
		var err error
		for i, ref := range im.refs {
			e := dockerAPI(ctx, "DELETE", "/images/"+(&url.URL{Path: ref}).EscapedPath(), 3*time.Minute, nil)
			// Der letzte Name nimmt die übrigen mit
			if de, ok := e.(*dockerError); ok && de.status == 404 && i > 0 {
				e = nil
			}
			if e != nil {
				err = e
			}
		}
		if done(orID(im), err) {
			res.Bytes += im.Bytes
		}
	}

	volumes := map[string]bool{}
	for _, v := range l.Volumes {
		volumes[v.Name] = true
	}
	for _, name := range req.Volumes {
		if !volumes[name] {
			done(name, errGone)
			continue
		}
		done(name, dockerAPI(ctx, "DELETE", "/volumes/"+url.PathEscape(name), 2*time.Minute, nil))
	}
	writeJSON(w, res)
}

func orID(im leftImage) string {
	if im.Name != "" {
		return im.Name
	}
	return im.ID
}
