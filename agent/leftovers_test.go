package main

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func cfg(name string, ok bool, raw string, images, volumes, services []string) stackConfig {
	s := stackConfig{Name: name, Dir: "/s/" + name, Project: name, OK: ok, Raw: raw, Images: images, Volumes: map[string]bool{}, Services: map[string]bool{}}
	for _, v := range volumes {
		s.Volumes[v] = true
	}
	for _, x := range services {
		s.Services[x] = true
	}
	return s
}

func labels(project, dir, service string) map[string]string {
	return map[string]string{"com.docker.compose.project": project, "com.docker.compose.project.working_dir": dir, "com.docker.compose.service": service}
}

func vol(name, project, key string) apiVolume {
	return apiVolume{Name: name, Labels: map[string]string{"com.docker.compose.project": project, "com.docker.compose.volume": key}}
}

func TestLeftoverVolumes(t *testing.T) {
	anon, anonUsed := strings.Repeat("a", 64), strings.Repeat("b", 64)
	stacks := []stackConfig{
		cfg("web", true, "volumes:\n  data:\n  # alt:\n  ruht:\n\nx-foo: 1\nservices:\n  weg:\n", nil, []string{"web_data", "geteilt"}, []string{"app"}),
		cfg("kaputt", false, "volumes:\n  a:\n  b: {name: fremdname}\n", nil, nil, nil),
	}
	cs := []apiContainer{
		{ID: "1", ImageID: "i", State: "exited", Labels: labels("extern", "/anderswo/extern", "x")},
		{ID: "2", ImageID: "i", State: "running", Labels: labels("web", "/s/web", "app")},
	}
	cs[1].Mounts = append(cs[1].Mounts, struct {
		Type   string `json:"Type"`
		Name   string `json:"Name"`
		Source string `json:"Source"`
	}{"volume", anonUsed, ""})
	l := findLeftovers(stacks, cs, nil, []apiVolume{
		vol("web_data", "web", "data"),     // Stack gestoppt, steht aber in der Datei
		vol("web_ruht", "web", "ruht"),     // deklariert, von keinem Dienst genutzt
		vol("web_alt", "web", "alt"),       // auskommentiert zählt als Erwähnung
		vol("web_weg", "web", "weg"),       // Rest (gleichnamiger Dienst zählt nicht)
		vol("geteilt", "geloescht", "g"),   // von web als externes Volume genutzt
		vol("kaputt_x", "kaputt", "x"),     // Datei nicht auswertbar
		vol("fremdname", "geloescht", "f"), // in nicht auswertbarer Datei erwähnt
		vol("extern_d", "extern", "d"),     // Projekt lebt außerhalb
		vol("geloescht_db", "geloescht", "db"),
		{Name: anon},
		{Name: anonUsed},
		{Name: "handarbeit"},
	})
	got := map[string]string{}
	for _, v := range l.Volumes {
		got[v.Name] = v.Stack + "|" + v.Project
	}
	want := map[string]string{"web_weg": "web|", "geloescht_db": "|geloescht", anon: "|", "handarbeit": "|"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("Volumes: %v\nerwartet %v", got, want)
	}
	if l.Owners.Volumes[anonUsed] != "web" {
		t.Error("namenloses Volume in Benutzung wird nicht zugeordnet")
	}
	if !reflect.DeepEqual(l.Unchecked, []string{"kaputt"}) {
		t.Error(l.Unchecked)
	}
}

func TestLeftoverImages(t *testing.T) {
	stacks := []stackConfig{
		cfg("web", true, "", []string{"docker.io/library/redis:8", "ghcr.io/x/app:2@sha256:gepinnt", "sha256:rollback"}, nil, nil),
		cfg("zwei", true, "", []string{"redis:7-alpine", "nginx"}, nil, nil),
		cfg("kaputt", false, "image: mariadb:${V}\n", nil, nil, nil),
	}
	cs := []apiContainer{{ID: "1", ImageID: "sha256:laeuft", Labels: labels("web", "/s/web", "app")}}
	l := findLeftovers(stacks, cs, []apiImage{
		{ID: "sha256:laeuft"},
		{ID: "sha256:a", RepoTags: []string{"redis:8"}},
		{ID: "sha256:b", RepoTags: []string{"nginx:latest"}},
		{ID: "sha256:rollback"},
		{ID: "sha256:c", RepoDigests: []string{"ghcr.io/x/app@sha256:gepinnt"}},
		{ID: "sha256:d", RepoTags: []string{"mariadb:11"}},
		{ID: "sha256:alt", RepoTags: []string{"<none>:<none>"}, RepoDigests: []string{"ghcr.io/x/app@sha256:alt"}, Size: 100, SharedSize: 60},
		{ID: "sha256:alt7", RepoTags: []string{"redis:7"}, Size: 5, SharedSize: -1},
		{ID: "sha256:gebaut", Labels: map[string]string{"com.docker.compose.project": "zwei"}},
		{ID: "sha256:namenlos"},
		{ID: "sha256:sonst", RepoTags: []string{"localhost:5000/redis:1"}},
	}, nil)
	got := map[string]string{}
	for _, im := range l.Images {
		got[strings.TrimPrefix(im.ID, "sha256:")] = im.Name + "|" + strings.Join(im.Stacks, "+")
	}
	want := map[string]string{"alt": "ghcr.io/x/app|web", "alt7": "redis:7|web+zwei", "gebaut": "|zwei", "namenlos": "|", "sonst": "localhost:5000/redis:1|"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("Images: %v\nerwartet %v", got, want)
	}
	if l.Images[0].Bytes != 40 || l.Images[1].Bytes != 5 {
		t.Error("Größe muss ohne geteilte Ebenen gelten:", l.Images[0].Bytes, l.Images[1].Bytes)
	}
}

func TestLeftoverContainers(t *testing.T) {
	stacks := []stackConfig{cfg("web", true, "", nil, nil, []string{"app"}), cfg("kaputt", false, "", nil, nil, nil)}
	once := labels("web", "/s/web", "app")
	once["com.docker.compose.oneoff"] = "True"
	l := findLeftovers(stacks, []apiContainer{
		{ID: "ok", Labels: labels("web", "/s/web", "app")},
		{ID: "verwaist", Names: []string{"/web-redis-1"}, State: "running", Labels: labels("web", "/s/web", "redis")},
		{ID: "einmal", State: "exited", Labels: once},
		{ID: "einmal-laeuft", State: "running", Labels: once},
		{ID: "woanders", Labels: labels("web", "/alt/web", "redis")},
		{ID: "unklar", Labels: labels("kaputt", "/s/kaputt", "x")},
		{ID: "ohne"},
	}, nil, nil)
	var got []string
	for _, c := range l.Containers {
		got = append(got, c.ID)
	}
	if !reflect.DeepEqual(got, []string{"verwaist", "einmal"}) {
		t.Error(got)
	}
}

func TestOldFolders(t *testing.T) {
	dir := t.TempDir()
	for _, d := range []string{"db", "db18", "conf", "bau", "ueber-container/innen", "variabel", ".git"} {
		os.MkdirAll(filepath.Join(dir, d), 0o755)
	}
	s := stackConfig{Name: "x", Dir: dir, OK: true, Raw: "services:\n  db:\n    image: docker.io/library/postgres:18\n    volumes: [\"./db18:/var/lib/db\", \"${BASIS}/variabel:/v\"]\n    env_file: conf/app.env\n"}
	got := oldFolders(s, []string{filepath.Join(dir, "ueber-container/innen"), filepath.Join(dir, "bau")})
	if !reflect.DeepEqual(got, []string{"db"}) {
		t.Error(got)
	}
	if got := oldFolders(s, []string{dir}); got != nil {
		t.Error("ganzer Ordner eingebunden:", got)
	}
	s.OK = false
	if oldFolders(s, nil) != nil {
		t.Error("nicht auswertbar, trotzdem gemeldet")
	}
}
