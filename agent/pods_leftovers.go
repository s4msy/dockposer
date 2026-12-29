package main

// Reste von Pods — Gegenstück zu leftovers.go für Podman.
//
// Zwei Unterschiede zu Docker bestimmen den Aufbau:
//
//   - Quadlet startet Container mit --rm. Ein gestoppter Pod hat deshalb gar
//     keinen Container mehr, und Podman hält seine Volumes für unbenutzt.
//     Maßgeblich sind allein die Dateien: Was irgendwo in einer Quadlet- oder
//     systemd-Datei erwähnt wird, ist kein Rest.
//   - Volumes tragen kein Etikett ihres Pods. Zuordnen lässt sich ein altes
//     Volume nur, wenn der Core es sich gemerkt hat (owners). Alte Images
//     dagegen kennt Podman noch beim Namen (Feld History).

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

type podLeftovers struct {
	Scope string `json:"scope"` // "user" | "root"
	leftovers
	Problem string `json:"problem,omitempty"`
}

type podmanImage struct {
	ID          string            `json:"Id"`
	Names       []string          `json:"Names"`
	RepoTags    []string          `json:"RepoTags"`
	RepoDigests []string          `json:"RepoDigests"`
	History     []string          `json:"History"` // frühere Namen
	Digest      string            `json:"Digest"`
	Labels      map[string]string `json:"Labels"`
	Created     int64             `json:"Created"`
	Size        int64             `json:"Size"`
}

type podmanVolume struct {
	Name      string            `json:"Name"`
	CreatedAt string            `json:"CreatedAt"`
	Labels    map[string]string `json:"Labels"`
}

// podSource: ein Pod mit allem, was in seinen Dateien steht
type podSource struct {
	Name   string
	Dir    string
	Units  []string
	Images []string // Werte von Image= und ImageTag=
	Raw    string
}

// podMentions: alle Wörter aus allen Quadlet- und systemd-Dateien
type podMentions struct {
	volumes  map[string]bool
	refs     []string
	patterns []*regexp.Regexp // Namen mit Platzhaltern wie %N-daten
}

var (
	volumeSplit = regexp.MustCompile(`[\s"',=:;]+`)
	refSplit    = regexp.MustCompile(`[\s"',=;]+`)
	specifier   = regexp.MustCompile(`%[a-zA-Z]`)
	imageLine   = regexp.MustCompile(`(?m)^\s*(?:Image|ImageTag)\s*=\s*"?([^\s"]+)`)
)

func (m *podMentions) add(text string) {
	if m.volumes == nil {
		m.volumes = map[string]bool{}
	}
	for _, w := range volumeSplit.Split(text, -1) {
		if w == "" || m.volumes[w] {
			continue
		}
		m.volumes[w] = true
		if stem, ok := strings.CutSuffix(w, ".volume"); ok {
			if strings.HasSuffix(stem, "@") {
				stem += "%i" // Vorlage: eine Instanz je Name
			}
			m.name("systemd-" + stem)
		}
		if strings.Contains(w, "%") && !strings.Contains(w, "/") {
			m.name(w)
		}
	}
	seen := map[string]bool{}
	for _, w := range refSplit.Split(text, -1) {
		if w != "" && !seen[w] {
			seen[w] = true
			m.refs = append(m.refs, w)
		}
	}
}

// name nimmt einen Volume-Namen auf; Platzhalter löst erst systemd auf, sie
// stehen hier für beliebigen Text.
func (m *podMentions) name(n string) {
	if !strings.Contains(n, "%") {
		m.volumes[n] = true
		return
	}
	var re strings.Builder
	last := 0
	for _, loc := range specifier.FindAllStringIndex(n, -1) {
		re.WriteString(regexp.QuoteMeta(n[last:loc[0]]) + ".*")
		last = loc[1]
	}
	re.WriteString(regexp.QuoteMeta(n[last:]))
	if p, err := regexp.Compile("^" + re.String() + "$"); err == nil {
		m.patterns = append(m.patterns, p)
	}
}

func (m podMentions) hasVolume(name string) bool {
	if m.volumes[name] {
		return true
	}
	for _, p := range m.patterns {
		if p.MatchString(name) {
			return true
		}
	}
	return false
}

func (m podMentions) hasImage(im apiImage) bool {
	for _, ref := range m.refs {
		if im.matches(ref) {
			return true
		}
	}
	return false
}

// ── Dateien lesen ──

var textFile = regexp.MustCompile(`\.(container|pod|volume|network|image|build|kube|artifact|service|conf|ya?ml|env)$`)

// readTexts sammelt die Textdateien eines Ordners. Tiefer als Unterordner wie
// app.container.d geht es nur bei Bedarf — Datenordner sollen nicht gelesen werden.
func readTexts(dir string, depth int) string {
	var b strings.Builder
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		path := filepath.Join(dir, e.Name())
		if e.IsDir() {
			if depth > 0 && strings.HasSuffix(e.Name(), ".d") {
				b.WriteString(readTexts(path, depth-1))
			}
			continue
		}
		if !textFile.MatchString(e.Name()) {
			continue
		}
		if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
			continue
		}
		if c, err := os.ReadFile(path); err == nil {
			b.WriteString(string(c) + "\n")
			// Der Name eines Volumes ergibt sich aus dem Dateinamen
			if filepath.Ext(path) == ".volume" {
				b.WriteString(e.Name() + "\n")
			}
		}
	}
	return b.String()
}

func readPodSources(sc *podScope) (pods []podSource, others string) {
	sc.fs(func() {
		others = readTexts(sc.Dir, 1)
		entries, _ := os.ReadDir(sc.Dir)
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			dir := filepath.Join(sc.Dir, e.Name())
			raw := readTexts(dir, 1)
			def, ok := readPodFiles(sc, e.Name())
			if !ok {
				others += raw // kein Pod, aber Quadlet liest auch diesen Ordner
				continue
			}
			p := podSource{Name: def.Name, Dir: dir, Units: def.Containers, Raw: raw}
			for _, m := range imageLine.FindAllStringSubmatch(raw, -1) {
				p.Images = append(p.Images, m[1])
			}
			pods = append(pods, p)
		}
		// Von Hand geschriebene Dienste mit `podman run --rm -v …`
		units := []string{"/etc/systemd/system"}
		if sc.Name == "user" {
			home := sc.home
			if home == "" {
				home, _ = os.UserHomeDir()
			}
			units = []string{filepath.Join(home, ".config/systemd/user"), "/etc/systemd/user"}
		}
		for _, u := range units {
			others += readTexts(u, 1)
		}
	})
	return pods, others
}

// generatedUnits: was systemd aus allen Suchpfaden macht, auch aus denen
// außerhalb des Pods-Ordners. Fehlerhafte Dateien lässt der Generator aus —
// die decken die gelesenen Texte ab.
func generatedUnits(ctx context.Context, sc *podScope) (string, error) {
	gen, args := quadletGenerator(sc)
	if gen == "" {
		return "", fmt.Errorf("Quadlet-Generator nicht gefunden — ist Podman vollständig installiert?")
	}
	c, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	out, err := sc.cmd(c, gen, args...).Output()
	if c.Err() != nil {
		return "", fmt.Errorf("Quadlet-Prüfung hat zu lange gedauert")
	}
	if len(out) == 0 && err != nil {
		return "", nil // kein einziger gültiger Eintrag
	}
	return string(out), nil
}

// ── Auswertung (ohne Podman testbar) ──

type podmanMounts struct {
	ID     string `json:"Id"`
	Config struct {
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
	Image  string `json:"Image"`
	Mounts []struct {
		Type   string `json:"Type"`
		Name   string `json:"Name"`
		Source string `json:"Source"`
	} `json:"Mounts"`
}

func emptyLeftovers() leftovers {
	return leftovers{
		Images: []leftImage{}, Containers: []leftContainer{}, Volumes: []leftVolume{}, Folders: []leftFolder{}, Unchecked: []string{},
		Owners: owners{Images: map[string][]string{}, Volumes: map[string]string{}},
	}
}

func podOwners(pods []podSource, cs []podmanMounts) owners {
	o := emptyLeftovers().Owners
	byUnit := map[string]string{}
	for _, p := range pods {
		for _, u := range p.Units {
			byUnit[u] = p.Name
		}
	}
	for _, c := range cs {
		pod := byUnit[c.Config.Labels["PODMAN_SYSTEMD_UNIT"]]
		if pod == "" {
			continue
		}
		id := strings.TrimPrefix(c.Image, "sha256:")
		o.Images[id] = addOnce(o.Images[id], pod)
		for _, m := range c.Mounts {
			if m.Type == "volume" && m.Name != "" {
				o.Volumes[m.Name] = pod
			}
		}
	}
	return o
}

// dangling: Volumes, die nach Podmans Auskunft kein Container benutzt
func findPodLeftovers(pods []podSource, mentions podMentions, cs []podmanMounts, images []podmanImage, dangling []podmanVolume) leftovers {
	l := emptyLeftovers()
	l.Owners = podOwners(pods, cs)

	used := map[string]bool{}
	for _, c := range cs {
		used[strings.TrimPrefix(c.Image, "sha256:")] = true
	}
	for _, pi := range images {
		if used[pi.ID] {
			continue
		}
		im := apiImage{ID: pi.ID, RepoTags: pi.Names, RepoDigests: pi.RepoDigests}
		if len(im.RepoTags) == 0 {
			im.RepoTags = pi.RepoTags
		}
		tags := realTags(im)
		if pi.Digest != "" {
			im.RepoDigests = append([]string{"@" + pi.Digest}, im.RepoDigests...)
		}
		names := append(append([]string{}, tags...), pi.History...)
		if isPauseImage(names) || mentions.hasImage(im) {
			continue
		}
		left := leftImage{ID: pi.ID, Tagged: len(tags) > 0, Digests: im.RepoDigests, Stacks: []string{}, Bytes: pi.Size, Created: pi.Created, refs: tags}
		if len(tags) == 0 {
			left.refs = []string{pi.ID}
		}
		for _, r := range pi.RepoDigests {
			names = append(names, repoOf(r))
		}
		if len(tags) > 0 {
			left.Name = strings.Join(tags, ", ")
		} else if len(names) > 0 {
			left.Name = shortRef(names[0])
		}
		for _, p := range pods {
			for _, ref := range p.Images {
				for _, n := range names {
					if repoOf(n) == repoOf(ref) {
						left.Stacks = addOnce(left.Stacks, p.Name)
					}
				}
			}
		}
		l.Images = append(l.Images, left)
	}

	for _, v := range dangling {
		// Aus podman-compose und Ähnlichem: deren Dateien kennen wir nicht
		if v.Labels["com.docker.compose.project"] != "" || v.Labels["io.podman.compose.project"] != "" {
			continue
		}
		if !mentions.hasVolume(v.Name) {
			l.Volumes = append(l.Volumes, leftVolume{Name: v.Name, Anonymous: anonVolume.MatchString(v.Name), Created: v.CreatedAt})
		}
	}
	sort.Slice(l.Images, func(i, j int) bool { return l.Images[i].Created > l.Images[j].Created })
	return l
}

// Infra-Image der Pods: Podman baut es bei Bedarf selbst
func isPauseImage(names []string) bool {
	for _, n := range names {
		if strings.Contains(n, "podman-pause") {
			return true
		}
	}
	return false
}

// ── Podman fragen ──

func podmanJSON(ctx context.Context, sc *podScope, into any, args ...string) error {
	out, err := sc.output(ctx, time.Minute, "podman", args...)
	if err != nil {
		return err
	}
	if strings.TrimSpace(out) == "" {
		return nil
	}
	return json.Unmarshal([]byte(out), into)
}

func podmanAllMounts(ctx context.Context, sc *podScope) ([]podmanMounts, error) {
	all, err := podmanPs(ctx, sc)
	if err != nil || len(all) == 0 {
		return nil, err
	}
	args := []string{"container", "inspect"}
	for _, c := range all {
		args = append(args, c.ID)
	}
	var cs []podmanMounts
	if err := podmanJSON(ctx, sc, &cs, args...); err != nil {
		// Zwischen beiden Aufrufen verschwunden — lieber abbrechen als raten
		return nil, err
	}
	return cs, nil
}

func scanPodLeftovers(ctx context.Context, sc *podScope) (leftovers, []podSource, []podmanMounts, error) {
	fail := func(err error) (leftovers, []podSource, []podmanMounts, error) {
		return emptyLeftovers(), nil, nil, err
	}
	var images []podmanImage
	if err := podmanJSON(ctx, sc, &images, "images", "--format", "json"); err != nil {
		return fail(err)
	}
	var dangling []podmanVolume
	if err := podmanJSON(ctx, sc, &dangling, "volume", "ls", "--filter", "dangling=true", "--format", "json"); err != nil {
		return fail(err)
	}
	pods, others := readPodSources(sc)
	units, err := generatedUnits(ctx, sc)
	if err != nil {
		return fail(err)
	}
	var m podMentions
	m.add(others)
	m.add(units)
	for _, p := range pods {
		m.add(p.Raw)
	}
	// Zuletzt die Container: Was inzwischen gestartet ist, gilt so als benutzt
	cs, err := podmanAllMounts(ctx, sc)
	if err != nil {
		return fail(err)
	}
	l := findPodLeftovers(pods, m, cs, images, dangling)
	return l, pods, cs, nil
}

var (
	dfImage  = regexp.MustCompile(`\s([0-9a-f]{12})\s.*\s(\S+)\s+(\S+)\s+(\S+)\s+\d+\s*$`)
	dfVolume = regexp.MustCompile(`^(\S+)\s+\d+\s+(\S+)\s*$`)
)

// parsePodmanDf liest `podman system df -v`. Die Tabelle ist die einzige Form:
// mit --format lässt Podman -v nicht zu.
func parsePodmanDf(out string) (images, volumes map[string]int64) {
	images, volumes = map[string]int64{}, map[string]int64{}
	section := ""
	for _, line := range strings.Split(out, "\n") {
		switch {
		case strings.HasSuffix(strings.TrimSpace(line), "space usage:"):
			section = line
		case strings.HasPrefix(section, "Images"):
			if m := dfImage.FindStringSubmatch(line); m != nil {
				images[m[1]] = parseHumanSize(m[4]) // UNIQUE SIZE: ohne geteilte Ebenen
			}
		case strings.HasPrefix(section, "Local Volumes"):
			if m := dfVolume.FindStringSubmatch(line); m != nil {
				volumes[m[1]] = parseHumanSize(m[2])
			}
		}
	}
	return images, volumes
}

func podmanSizes(ctx context.Context, sc *podScope) (images, volumes map[string]int64) {
	out, _ := sc.output(ctx, 4*time.Minute, "podman", "system", "df", "-v")
	return parsePodmanDf(out)
}

func podLeftoversReport(ctx context.Context, sc *podScope) podLeftovers {
	l, pods, cs, err := scanPodLeftovers(ctx, sc)
	res := podLeftovers{Scope: sc.Name, leftovers: l}
	if err != nil {
		res.Problem = err.Error()
		return res
	}
	if len(l.Images)+len(l.Volumes) > 0 {
		images, volumes := podmanSizes(ctx, sc)
		for i := range l.Images {
			if n, ok := images[l.Images[i].ID[:min(12, len(l.Images[i].ID))]]; ok {
				l.Images[i].Bytes = n
			}
		}
		for i := range l.Volumes {
			if n, ok := volumes[l.Volumes[i].Name]; ok {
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
	for _, p := range pods {
		for _, w := range volumeSplit.Split(p.Raw, -1) {
			if strings.HasPrefix(w, "./") || strings.HasPrefix(w, "../") {
				binds = append(binds, filepath.Join(p.Dir, w))
			}
		}
	}
	tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	sc.fs(func() {
		for _, p := range pods {
			for _, name := range oldFolders(stackConfig{Name: p.Name, Dir: p.Dir, OK: true, Raw: p.Raw}, binds) {
				if strings.HasSuffix(name, ".d") {
					continue // Ergänzungen zu Quadlet-Dateien
				}
				if size, partial := folderSize(tctx, filepath.Join(p.Dir, name)); size >= minFolder || partial {
					res.Folders = append(res.Folders, leftFolder{Stack: p.Name, Name: name, Bytes: size, Partial: partial})
				}
			}
		}
	})
	return res
}

func enabledScopes() []*podScope {
	var out []*podScope
	for _, sc := range podScopes {
		if sc.Enabled {
			out = append(out, sc)
		}
	}
	return out
}

func deletePodLeftovers(ctx context.Context, sc *podScope, req leftRequest) (leftResult, error) {
	res := leftResult{Failed: []leftFailure{}}
	l, _, _, err := scanPodLeftovers(ctx, sc)
	if err != nil {
		return res, err
	}
	images := map[string]leftImage{}
	for _, im := range l.Images {
		images[im.ID] = im
	}
	for _, id := range req.Images {
		im, ok := images[id]
		if !ok {
			res.add(id, errLeftGone)
			continue
		}
		// Ohne --force: Was doch noch ein Container benutzt, lehnt Podman ab
		_, err := sc.output(ctx, 3*time.Minute, "podman", append([]string{"image", "rm"}, im.refs...)...)
		if res.add(orID(im), err) {
			res.Bytes += im.Bytes
		}
	}
	volumes := map[string]bool{}
	for _, v := range l.Volumes {
		volumes[v.Name] = true
	}
	for _, name := range req.Volumes {
		if !volumes[name] {
			res.add(name, errLeftGone)
			continue
		}
		_, err := sc.output(ctx, 2*time.Minute, "podman", "volume", "rm", name)
		res.add(name, err)
	}
	for _, id := range req.Containers {
		res.add(id, errLeftGone)
	}
	return res, nil
}

// GET /v1/pods/{name}/volumes — benannte Volumes, die nur dieser Pod erwähnt
func handlePodVolumes(w http.ResponseWriter, r *http.Request) {
	def, ok := podFromRequest(w, r)
	if !ok {
		return
	}
	var all []podmanVolume
	if err := podmanJSON(r.Context(), def.Scope, &all, "volume", "ls", "--format", "json"); err != nil {
		httpErr(w, 502, err.Error())
		return
	}
	pods, rest := readPodSources(def.Scope)
	var own, others podMentions
	own.add("")
	others.add(rest)
	for _, p := range pods {
		if p.Name == def.Name {
			own.add(p.Raw)
		} else {
			others.add(p.Raw)
		}
	}
	out := []leftVolume{}
	for _, v := range all {
		if own.hasVolume(v.Name) && !others.hasVolume(v.Name) {
			out = append(out, leftVolume{Name: v.Name, Stack: def.Name, Created: v.CreatedAt})
		}
	}
	if len(out) > 0 {
		_, sizes := podmanSizes(r.Context(), def.Scope)
		for i := range out {
			if n, ok := sizes[out[i].Name]; ok {
				out[i].Bytes = &n
			}
		}
	}
	writeJSON(w, out)
}

// POST /v1/pods-leftovers/delete?scope=user|root
func handlePodLeftoversDelete(w http.ResponseWriter, r *http.Request) {
	sc := scopeOrFail(w, r)
	if sc == nil {
		return
	}
	var req leftRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		httpErr(w, 400, "ungültige Anfrage")
		return
	}
	res, err := deletePodLeftovers(context.WithoutCancel(r.Context()), sc, req)
	if err != nil {
		httpErr(w, 502, err.Error())
		return
	}
	writeJSON(w, res)
}
