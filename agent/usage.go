package main

// Verbrauch je Stack und Pod für die Übersicht: dieselben Zahlen wie auf der
// Detailseite, aber hier schon zusammengezählt. Der Core kennt nur Namen von
// Stacks, nicht welcher Container wozu gehört.

import (
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type usageRow struct {
	Name  string  `json:"name"`
	Scope string  `json:"scope,omitempty"` // Pods: "user" oder "root"
	CPU   float64 `json:"cpu"`             // Prozent, 100 = ein Kern
	Mem   int64   `json:"mem"`             // Bytes
}

type usageKey struct{ scope, name string }

type usageSum map[usageKey]*usageRow

func (s usageSum) add(k usageKey, st statRow) {
	row := s[k]
	if row == nil {
		row = &usageRow{Name: k.name, Scope: k.scope}
		s[k] = row
	}
	cpu, _ := strconv.ParseFloat(strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(st.CPUPerc), "%")), 64)
	row.CPU += cpu
	used, _, _ := strings.Cut(st.MemUsage, "/")
	row.Mem += parseHumanSize(used)
}

// Zeilen aus `docker ps`: Name, Arbeitsverzeichnis, Projekt → Stack-Ordner.
// Ohne working_dir-Label (ältere Compose-Versionen) zählt der Projektname.
func stackOwners(psOut, root string, stacks []string) map[string]string {
	byProject := map[string]string{}
	known := map[string]bool{}
	for _, s := range stacks {
		byProject[projectNameFor(s)] = s
		known[s] = true
	}
	owners := map[string]string{}
	for _, line := range nonEmptyLines(psOut) {
		cols := strings.Split(line, "\t")
		if len(cols) < 3 {
			continue
		}
		if cols[1] != "" {
			dir := filepath.Clean(cols[1])
			if name := filepath.Base(dir); filepath.Dir(dir) == root && known[name] {
				owners[cols[0]] = name
			}
			continue // läuft aus einem fremden Ordner
		}
		if s, ok := byProject[strings.TrimSpace(cols[2])]; ok {
			owners[cols[0]] = s
		}
	}
	return owners
}

// GET /v1/usage
func handleUsage(w http.ResponseWriter, r *http.Request) {
	sum := usageSum{}
	if dockerEnabled() {
		out, err := run(r.Context(), "", 20*time.Second, "docker", "ps",
			"--filter", "label=com.docker.compose.project", "--format",
			`{{.Names}}`+"\t"+`{{.Label "com.docker.compose.project.working_dir"}}`+"\t"+`{{.Label "com.docker.compose.project"}}`)
		if err == nil {
			owners := stackOwners(out, stacksDir, stackNames())
			rows, _ := dockerStats(r.Context())
			for _, st := range rows {
				if s, ok := owners[st.Name]; ok {
					sum.add(usageKey{"", s}, st)
				}
			}
		}
	}
	for _, sc := range podScopes {
		if !sc.Enabled {
			continue
		}
		all, err := podmanPs(r.Context(), sc)
		if err != nil {
			continue
		}
		owners := map[string]string{}
		for _, def := range listPods(sc) {
			for _, c := range containersOf(def, all) {
				for _, n := range c.Names {
					owners[n] = def.Name
				}
			}
		}
		for _, st := range podmanStatsIn(r.Context(), sc) {
			if p, ok := owners[st.Name]; ok {
				sum.add(usageKey{sc.Name, p}, st)
			}
		}
	}
	rows := make([]usageRow, 0, len(sum))
	for _, row := range sum {
		rows = append(rows, *row)
	}
	resp := map[string]any{"items": rows}
	var fs syscall.Statfs_t
	if err := syscall.Statfs(dataPath(), &fs); err == nil {
		resp["disk"] = map[string]uint64{"free": fs.Bavail * uint64(fs.Bsize), "total": fs.Blocks * uint64(fs.Bsize)}
	}
	writeJSON(w, resp)
}

// Der Pfad, dessen Platte zählt: Stacks, sonst der erste aktive Pod-Bereich
func dataPath() string {
	if stacksDir != "" {
		return stacksDir
	}
	for _, sc := range podScopes {
		if sc.Enabled {
			return sc.Dir
		}
	}
	return "/"
}
