package main

// „Hierher übernehmen": Container, die aus einem anderen Ordner gestartet
// wurden, einmal aus diesem neu erstellen.
//
// Bewusst nur für den Fall, in dem sich dabei NICHTS ändert außer dem
// Ordnervermerk: gleiche Datenordner, gleiches Image, gleiche Konfiguration.
// Das kommt vor, wenn ein anderes Werkzeug denselben Stacks-Ordner unter einem
// anderen Pfad eingebunden hatte. Alles andere (Daten kopieren, Images
// umbenennen, Datenbanken) bleibt Handarbeit — eine halbrichtige Automatik
// kostet dort Daten.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

type adoptMount struct {
	Type        string `json:"Type"`
	Name        string `json:"Name"`
	Source      string `json:"Source"`
	Destination string `json:"Destination"`
}

type adoptContainer struct {
	ID    string `json:"Id"`
	Name  string `json:"Name"`
	Image string `json:"Image"` // Image-ID
	State struct {
		Status string `json:"Status"`
	} `json:"State"`
	Config struct {
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
	Mounts []adoptMount `json:"Mounts"`
}

type adoptConfig struct {
	Services map[string]struct {
		Image   string `json:"image"`
		Volumes []struct {
			Type   string `json:"type"`
			Source string `json:"source"`
			Target string `json:"target"`
		} `json:"volumes"`
	} `json:"services"`
	Volumes map[string]struct {
		Name string `json:"name"`
	} `json:"volumes"`
	Name string `json:"name"`
}

type adoptPlan struct {
	Dirs    []string `json:"dirs"`    // fremde Ordner, leer = nichts zu tun
	OK      bool     `json:"ok"`      // Übernahme ändert nur den Ordnervermerk
	Reasons []string `json:"reasons"` // sonst: warum nicht
}

// Anonyme Volumes (aus dem Image) übernimmt Compose beim Neuerstellen selbst
var anonVolume = regexp.MustCompile(`^[0-9a-f]{64}$`)

// adoptProblems vergleicht laufende Container mit der compose.yaml dieses
// Ordners. imageID löst einen Image-Namen lokal auf ("" = nicht vorhanden).
func adoptProblems(cfg adoptConfig, cs []adoptContainer, imageID func(string) string) []string {
	var problems []string
	for _, c := range cs {
		service := c.Config.Labels["com.docker.compose.service"]
		name := strings.TrimPrefix(c.Name, "/")
		svc, ok := cfg.Services[service]
		if !ok {
			problems = append(problems, name+": steht nicht in der compose.yaml dieses Ordners")
			continue
		}
		if c.State.Status != "running" {
			problems = append(problems, name+": läuft nicht")
		}
		image := svc.Image
		if image == "" {
			image = cfg.Name + "-" + service // selbst gebaut, Compose vergibt den Namen
		}
		if imageID(image) != c.Image {
			problems = append(problems, name+": läuft mit einem anderen Image als "+image)
		}

		want := map[string]string{} // Ziel im Container → Quelle
		for _, v := range svc.Volumes {
			switch v.Type {
			case "bind":
				want[v.Target] = v.Source
			case "volume":
				if v.Source == "" {
					continue // anonym
				}
				vol := cfg.Volumes[v.Source].Name
				if vol == "" {
					vol = cfg.Name + "_" + v.Source
				}
				want[v.Target] = vol
			}
		}
		for _, m := range c.Mounts {
			have := ""
			switch m.Type {
			case "bind":
				have = m.Source
			case "volume":
				if _, named := want[m.Destination]; !named && anonVolume.MatchString(m.Name) {
					continue
				}
				have = m.Name
			default:
				continue // tmpfs u. Ä. trägt keine Daten
			}
			if want[m.Destination] != have {
				problems = append(problems, fmt.Sprintf("%s: %s liegt in %s, hier wäre es %s", name, m.Destination, have, orNone(want[m.Destination])))
			}
			delete(want, m.Destination)
		}
		for target, src := range want {
			problems = append(problems, fmt.Sprintf("%s: %s aus %s ist im laufenden Container nicht eingebunden", name, target, src))
		}
	}
	sort.Strings(problems)
	return problems
}

func orNone(s string) string {
	if s == "" {
		return "nicht eingebunden"
	}
	return s
}

func planAdopt(ctx context.Context, dir string) adoptPlan {
	plan := adoptPlan{Dirs: foreignDirs(ctx, dir), Reasons: []string{}}
	if len(plan.Dirs) == 0 {
		plan.Dirs = []string{}
		return plan
	}
	give := func(reason string) adoptPlan {
		plan.Reasons = append(plan.Reasons, reason)
		return plan
	}
	out, err := composeConfigJSON(ctx, dir)
	if err != nil {
		return give("compose.yaml nicht lesbar: " + err.Error())
	}
	var cfg adoptConfig
	if err := json.Unmarshal([]byte(out), &cfg); err != nil {
		return give("compose.yaml nicht lesbar: " + err.Error())
	}
	ids, err := run(ctx, dir, 20*time.Second, "docker", "compose", "ps", "--all", "--quiet")
	if err != nil {
		return give("Container nicht abrufbar")
	}
	raw, err := run(ctx, "", 20*time.Second, "docker", append([]string{"inspect"}, strings.Fields(ids)...)...)
	var cs []adoptContainer
	if err != nil || json.Unmarshal([]byte(raw), &cs) != nil {
		return give("Container nicht abrufbar")
	}
	host, _ := os.Hostname()
	for _, c := range cs {
		// Der Agent darf sich nicht selbst neu erstellen: Er bräche mittendrin ab
		if len(host) >= 12 && strings.HasPrefix(c.ID, host) {
			return give("In diesem Stack läuft der Dockposer-Agent selbst")
		}
	}
	plan.Reasons = append(plan.Reasons, adoptProblems(cfg, cs, func(image string) string {
		id, err := run(ctx, "", 10*time.Second, "docker", "image", "inspect", "--format", "{{.Id}}", image)
		if err != nil {
			return ""
		}
		return strings.TrimSpace(id)
	})...)
	if len(plan.Reasons) > 0 {
		return plan
	}
	// Den Rest (Umgebung, Ports, Netze, fehlende Dienste) beurteilt Compose selbst
	changed, usable := confirmDrift(ctx, dir, "")
	if !usable {
		return give("Compose kann die Änderung nicht vorab prüfen")
	}
	if len(changed) > 0 {
		return give("Konfiguration weicht ab: " + strings.Join(changed, ", "))
	}
	plan.OK = true
	return plan
}

// Nur stdout: Compose schreibt Warnungen (unbenutzte Variablen, veraltetes
// `version:`) auf stderr, gemischt wäre das JSON unlesbar.
func composeConfigJSON(ctx context.Context, dir string) (string, error) {
	var sc *podScope // ohne Benutzerwechsel
	c, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	cmd := sc.cmd(c, "docker", "compose", "config", "--format", "json")
	cmd.Dir = dir
	var out, errb strings.Builder
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("%s", lastLine(errb.String()))
	}
	return out.String(), nil
}

// GET /v1/stacks/{name}/adopt — was spräche dagegen?
func handleAdoptCheck(w http.ResponseWriter, r *http.Request) {
	dir, ok := stackDir(w, r)
	if !ok {
		return
	}
	writeJSON(w, planAdopt(r.Context(), dir))
}

// POST /v1/stacks/{name}/adopt
func handleAdopt(w http.ResponseWriter, r *http.Request) {
	dir, ok := stackDir(w, r)
	if !ok {
		return
	}
	mu, _ := stackLocks.LoadOrStore(r.PathValue("name"), &sync.Mutex{})
	lock := mu.(*sync.Mutex)
	if !lock.TryLock() {
		httpErr(w, 409, "Auf diesem Stack läuft bereits eine Aktion")
		return
	}
	defer lock.Unlock()
	f, okF := w.(http.Flusher)
	if !okF {
		httpErr(w, 500, "Streaming nicht unterstützt")
		return
	}
	plan := planAdopt(r.Context(), dir)
	if len(plan.Dirs) == 0 {
		httpErr(w, 409, "Alle Container laufen bereits aus diesem Ordner")
		return
	}
	if !plan.OK {
		httpErr(w, 409, "Übernahme nicht möglich: "+strings.Join(plan.Reasons, "; "))
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(200)
	emit := func(line string) {
		fmt.Fprintf(w, "data: %s\n\n", line)
		f.Flush()
	}

	// Nicht am Zuhörer hängen: Wer über den Proxy zusieht, der gerade neu
	// erstellt wird, verliert die Verbindung — der Lauf muss trotzdem durch.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 10*time.Minute)
	defer cancel()
	emit("Daten, Images und Konfiguration sind gleich — Container werden neu erstellt …")
	exit := runStream(ctx, dir, w, f, "up", "-d", "--force-recreate", "--no-build", "--pull", "never")
	if exit == 0 {
		if rest := foreignDirs(ctx, dir); len(rest) > 0 {
			emit("Noch Container aus " + strings.Join(rest, ", "))
			exit = 1
		} else if reason := stabilize(ctx, dir, 20, map[string]psRow{}, emit); reason != "" {
			emit("Übernommen, aber: " + reason)
			exit = 1
		} else {
			emit("✓ Übernommen, alle Container laufen.")
		}
	}
	fmt.Fprintf(w, "event: exit\ndata: %d\n\n", exit)
	f.Flush()
}
