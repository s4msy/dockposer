package main

import (
	"encoding/json"
	"strings"
	"testing"
)

const adoptCfg = `{"name":"web","services":{
 "app":{"image":"nginx:1","volumes":[{"type":"bind","source":"/srv/stacks/web/data","target":"/data"},{"type":"volume","source":"db","target":"/db"}]},
 "own":{"build":{"context":"."}}},
 "volumes":{"db":{"name":"web_db"}}}`

func TestAdoptProblems(t *testing.T) {
	images := map[string]string{"nginx:1": "sha256:a", "web-own": "sha256:b"}
	check := func(change func(cs []adoptContainer)) string {
		var cfg adoptConfig
		if err := json.Unmarshal([]byte(adoptCfg), &cfg); err != nil {
			t.Fatal(err)
		}
		cs := make([]adoptContainer, 2)
		cs[0].Name, cs[0].Image, cs[0].State.Status = "/web-app-1", "sha256:a", "running"
		cs[0].Config.Labels = map[string]string{"com.docker.compose.service": "app"}
		cs[0].Mounts = []adoptMount{
			{Type: "bind", Source: "/srv/stacks/web/data", Destination: "/data"},
			{Type: "volume", Name: "web_db", Destination: "/db"},
			{Type: "volume", Name: strings.Repeat("ab", 32), Destination: "/cache"},
		}
		cs[1].Name, cs[1].Image, cs[1].State.Status = "/web-own-1", "sha256:b", "running"
		cs[1].Config.Labels = map[string]string{"com.docker.compose.service": "own"}
		change(cs)
		return strings.Join(adoptProblems(cfg, cs, func(i string) string { return images[i] }), "\n")
	}
	if got := check(func([]adoptContainer) {}); got != "" {
		t.Fatalf("einfacher Fall abgelehnt: %s", got)
	}
	for want, change := range map[string]func([]adoptContainer){
		"/data liegt in /opt/web/data":   func(c []adoptContainer) { c[0].Mounts[0].Source = "/opt/web/data" },
		"/db liegt in alt_db":            func(c []adoptContainer) { c[0].Mounts[1].Name = "alt_db" },
		"/data aus /srv/stacks/web/data": func(c []adoptContainer) { c[0].Mounts = c[0].Mounts[1:] },
		"/x liegt in /opt/x": func(c []adoptContainer) {
			c[0].Mounts[0] = adoptMount{Type: "bind", Source: "/opt/x", Destination: "/x"}
		},
		"anderen Image als web-own":       func(c []adoptContainer) { c[1].Image = "sha256:arcane" },
		"web-own-1: läuft nicht":          func(c []adoptContainer) { c[1].State.Status = "exited" },
		"steht nicht in der compose.yaml": func(c []adoptContainer) { c[1].Config.Labels["com.docker.compose.service"] = "weg" },
	} {
		if got := check(change); !strings.Contains(got, want) {
			t.Errorf("erwartet %q, bekam %q", want, got)
		}
	}
}
