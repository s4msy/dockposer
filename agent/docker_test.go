package main

import (
	"archive/tar"
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Prüft gegen ein echtes Docker, was sich nicht nachbilden lässt. Legt nur
// Projekte und ein Image mit dem Präfix „dockposer-test" an und räumt sie ab.
//
//	DOCKPOSER_TEST_DOCKER=1 go test -run TestDocker ./...

const testImage = "dockposer-test:1"

func sh(t *testing.T, dir, name string, args ...string) string {
	t.Helper()
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%s %v: %v\n%s", name, args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// Winziges Image ohne Registry: ein Programm, das wartet und SIGTERM übergeht.
func buildTestImage(t *testing.T) {
	dir := t.TempDir()
	src := "package main\nimport (\"os\"; \"os/signal\"; \"time\")\nfunc main() { signal.Notify(make(chan os.Signal, 1)); for { time.Sleep(time.Hour) } }\n"
	os.WriteFile(filepath.Join(dir, "main.go"), []byte(src), 0o644)
	cmd := exec.Command("go", "build", "-o", "wait", "main.go")
	cmd.Dir, cmd.Env = dir, append(os.Environ(), "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("Testprogramm: %v\n%s", err, out)
	}
	bin, _ := os.ReadFile(filepath.Join(dir, "wait"))
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	tw.WriteHeader(&tar.Header{Name: "wait", Mode: 0o755, Size: int64(len(bin))})
	tw.Write(bin)
	tw.Close()
	imp := exec.Command("docker", "import", "--change", `ENTRYPOINT ["/wait"]`, "-", testImage)
	imp.Stdin = &buf
	if out, err := imp.CombinedOutput(); err != nil {
		t.Fatalf("Testimage: %v\n%s", err, out)
	}
	t.Cleanup(func() { exec.Command("docker", "rmi", "-f", testImage).Run() })
}

func TestDocker(t *testing.T) {
	if os.Getenv("DOCKPOSER_TEST_DOCKER") == "" {
		t.Skip("DOCKPOSER_TEST_DOCKER=1 setzen, um gegen ein echtes Docker zu prüfen")
	}
	buildTestImage(t)
	oldStacks := stacksDir
	stacksDir = t.TempDir()
	t.Cleanup(func() { stacksDir = oldStacks })

	mux := http.NewServeMux()
	mux.HandleFunc("POST /{name}/up", action("up", "-d"))
	mux.HandleFunc("POST /{name}/down", action("down"))
	mux.HandleFunc("POST /{name}/adopt", handleAdopt)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	post := func(ctx context.Context, path string) (int, string) {
		req, _ := http.NewRequestWithContext(ctx, "POST", srv.URL+path, nil)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, err.Error()
		}
		defer res.Body.Close()
		var b bytes.Buffer
		b.ReadFrom(res.Body)
		return res.StatusCode, b.String()
	}
	const base = "services:\n  app:\n    image: " + testImage + "\n    network_mode: none\n    stop_grace_period: 2s\n"
	// Stack unter root/<name>; das Projekt heißt wie der Ordner
	stack := func(t *testing.T, root, name string, files map[string]string) string {
		dir := filepath.Join(root, name)
		os.MkdirAll(dir, 0o755)
		for f, c := range files {
			if err := os.WriteFile(filepath.Join(dir, f), []byte(c), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		t.Cleanup(func() { exec.Command("docker", "rm", "-f", name+"-app-1").Run() })
		return dir
	}
	inspect := func(t *testing.T, name, format string) string {
		return sh(t, "", "docker", "inspect", "-f", format, name+"-app-1")
	}
	const mounts = "{{range .Mounts}}{{.Source}}:{{.Destination}} {{end}}"
	const workdir = `{{index .Config.Labels "com.docker.compose.project.working_dir"}}`

	t.Run("Rollback behält die Mounts aus der Override-Datei", func(t *testing.T) {
		dir := stack(t, stacksDir, "dockposer-test-rollback", map[string]string{
			"compose.yaml":          base,
			"compose.override.yaml": "services:\n  app:\n    volumes: [\"./daten:/data\"]\n",
		})
		sh(t, dir, "docker", "compose", "up", "-d")
		var outcome string
		doRollback(context.Background(), dir, httptest.NewRecorder(), httptest.NewRecorder(),
			map[string]string{"app": testImage}, map[string]psRow{},
			func(string) {}, func(res string, _ map[string]any) { outcome = res }, "Test")
		if outcome != "rolled_back" {
			t.Errorf("Ergebnis %q, erwartet rolled_back", outcome)
		}
		if got := inspect(t, "dockposer-test-rollback", mounts); got != dir+"/daten:/data" {
			t.Errorf("Mounts nach dem Rollback: %q", got)
		}
	})

	t.Run("Container aus anderem Ordner", func(t *testing.T) {
		elsewhere := t.TempDir()
		data := t.TempDir()
		same := base + "    volumes: [\"" + data + ":/data\"]\n"
		relative := base + "    volumes: [\"./daten:/data\"]\n"
		for name, compose := range map[string]string{"dockposer-test-gleich": same, "dockposer-test-anders": relative} {
			old := stack(t, elsewhere, name, map[string]string{"compose.yaml": compose})
			dir := stack(t, stacksDir, name, map[string]string{"compose.yaml": compose})
			sh(t, old, "docker", "compose", "up", "-d")
			before := inspect(t, name, "{{.Id}}")
			for _, verb := range []string{"up", "down"} {
				if code, body := post(context.Background(), "/"+name+"/"+verb); code != 409 {
					t.Errorf("%s %s: %d %s, erwartet 409", name, verb, code, body)
				}
			}
			code, body := post(context.Background(), "/"+name+"/adopt")
			if name == "dockposer-test-anders" {
				if code != 409 || inspect(t, name, "{{.Id}}") != before {
					t.Errorf("Übernahme trotz anderer Daten: %d %s", code, body)
				}
				continue
			}
			if code != 200 || !strings.Contains(body, "event: exit\ndata: 0") {
				t.Errorf("Übernahme: %d %s", code, body)
			}
			if got := inspect(t, name, workdir); got != dir {
				t.Errorf("Container gehört zu %q, erwartet %q", got, dir)
			}
			if got := inspect(t, name, mounts); got != data+":/data" {
				t.Errorf("Mounts nach der Übernahme: %q", got)
			}
		}
	})

	t.Run("Reste: gelöscht wird nur, was kein Stack mehr braucht", func(t *testing.T) {
		const name = "dockposer-test-reste"
		all := base + "    volumes: [\"daten:/a\", \"alt:/b\"]\n  weg:\n    image: dockposer-test-alt:1\n    network_mode: none\n    stop_grace_period: 0s\n    volumes: [/namenlos]\nvolumes:\n  daten:\n  alt:\n"
		dir := stack(t, stacksDir, name, map[string]string{"compose.yaml": all})
		sh(t, "", "docker", "tag", testImage, "dockposer-test-alt:0")
		// Eigenes Image, damit es nach dem Umtaggen wirklich namenlos ist
		const c = "dockposer-test-kopie"
		sh(t, "", "docker", "create", "--network", "none", "--name", c, testImage)
		sh(t, "", "sh", "-c", "docker export "+c+" | docker import --change 'ENTRYPOINT [\"/wait\"]' - dockposer-test-alt:1; docker rm "+c)
		old := sh(t, "", "docker", "image", "inspect", "-f", "{{.Id}}", "dockposer-test-alt:1")
		t.Cleanup(func() {
			exec.Command("docker", "compose", "-p", name, "down", "-v").Run()
			exec.Command("docker", "volume", "rm", name+"_daten", name+"_alt").Run()
			exec.Command("docker", "rmi", "-f", "dockposer-test-alt:0", "dockposer-test-alt:1", old).Run()
		})
		sh(t, dir, "docker", "compose", "up", "-d")
		scan := func() leftovers {
			l, _, _, err := scanLeftovers(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			return l
		}
		var anon string
		for v, s := range scan().Owners.Volumes {
			if s == name {
				anon = v
			}
		}
		if anon == "" || len(scan().Owners.Images[old]) != 1 {
			t.Fatal("Zuordnung fehlt")
		}

		// Dienst „weg" und Volume „alt" verschwinden aus der Datei, das Image bekommt einen Nachfolger
		os.WriteFile(filepath.Join(dir, "compose.yaml"), []byte(base+"    volumes: [\"daten:/a\"]\nvolumes:\n  daten:\n"), 0o644)
		sh(t, dir, "docker", "compose", "up", "-d")
		sh(t, "", "docker", "tag", testImage, "dockposer-test-alt:1")

		remove := func(body string) string {
			rec := httptest.NewRecorder()
			handleLeftoversDelete(rec, httptest.NewRequest("POST", "/", strings.NewReader(body)))
			return rec.Body.String()
		}
		l := scan()
		if len(l.Containers) != 1 || l.Containers[0].Service != "weg" {
			t.Fatalf("Container: %+v", l.Containers)
		}
		// Noch benutzt: Image und namenloses Volume des verwaisten Containers, Daten des Stacks
		out := remove(`{"images":["` + old + `"],"volumes":["` + anon + `","` + name + `_daten"]}`)
		if !strings.Contains(out, `"removed":0`) {
			t.Fatalf("Benutztes gelöscht: %s", out)
		}
		sh(t, dir, "docker", "compose", "stop")
		out = remove(`{"containers":["` + l.Containers[0].ID + `"],"images":[],"volumes":["` + name + `_daten"]}`)
		if !strings.Contains(out, `"removed":1`) {
			t.Fatal(out)
		}
		out = remove(`{"images":["` + old + `"],"volumes":["` + anon + `","` + name + `_alt"]}`)
		if !strings.Contains(out, `"removed":3`) {
			t.Fatal(out)
		}
		sh(t, "", "docker", "volume", "inspect", name+"_daten")
		sh(t, "", "docker", "image", "inspect", testImage)
		if len(volumeSizes(context.Background())) == 0 {
			t.Error("Volume-Größen fehlen")
		}
	})

	t.Run("down läuft zu Ende, auch wenn niemand mehr zuhört", func(t *testing.T) {
		const name = "dockposer-test-down"
		dir := stack(t, stacksDir, name, map[string]string{"compose.yaml": base})
		sh(t, dir, "docker", "compose", "up", "-d")
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		post(ctx, "/"+name+"/down") // bricht ab, während der Container noch stoppt
		for i := 0; i < 20; i++ {
			if sh(t, "", "docker", "ps", "-aq", "--filter", "name="+name) == "" {
				return
			}
			time.Sleep(500 * time.Millisecond)
		}
		t.Error("Container ist noch da")
	})
}
