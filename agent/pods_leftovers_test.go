package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
)

func writeTree(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for f, c := range files {
		p := filepath.Join(root, f)
		os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(c), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// Ein gestoppter Pod hat keine Container — nur die Dateien schützen seine Daten.
func TestPodVolumesProtectedByFiles(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{
		"web/app.container":             "[Container]\nImage=nginx:1\nVolume=daten.volume:/a\nVolume=benannt:/b:Z\nMount=type=volume,source=gemountet,destination=/m\nPodmanArgs=--volume=\"args:/x\"\n",
		"web/daten.volume":              "[Volume]\n",
		"web/spez.volume":               "[Volume]\nVolumeName=%N-eigen\n",
		"web/vorlage@.volume":           "[Volume]\n",
		"web/app.container.d/plus.conf": "[Container]\nVolume=ergaenzt:/z\n",
		"web/stack.yaml":                "claimName: aus-kube\n",
		"lose.container":                "[Container]\nImage=x\nVolume=lose-daten:/l\n",
		"nurvolume/allein.volume":       "[Volume]\nVolumeName=allein-daten\n",
	})
	pods, others := readPodSources(&podScope{Name: "root", Dir: root})
	if len(pods) != 1 || pods[0].Name != "web" {
		t.Fatalf("Pods: %+v", pods)
	}
	var m podMentions
	m.add(others)
	m.add(pods[0].Raw)
	var vols []podmanVolume
	for _, n := range []string{"systemd-daten", "benannt", "gemountet", "args", "spez-volume-eigen", "systemd-vorlage@eins", "ergaenzt", "aus-kube", "lose-daten", "allein-daten", "alt", "systemd-alt", "benannt2"} {
		vols = append(vols, podmanVolume{Name: n})
	}
	vols = append(vols, podmanVolume{Name: "compose_x", Labels: map[string]string{"com.docker.compose.project": "x"}})
	var got []string
	for _, v := range findPodLeftovers(pods, m, nil, nil, vols).Volumes {
		got = append(got, v.Name)
	}
	if want := []string{"alt", "systemd-alt", "benannt2"}; !reflect.DeepEqual(got, want) {
		t.Errorf("Reste: %v, erwartet %v", got, want)
	}
}

func TestPodImages(t *testing.T) {
	pods := []podSource{
		{Name: "web", Units: []string{"app.service"}, Images: []string{"docker.io/library/nginx:1", "app.build"}},
		{Name: "bau", Images: []string{"localhost/eigen:latest"}},
	}
	var m podMentions
	m.add("Image=docker.io/library/nginx:1\nImageTag=localhost/eigen:latest\nImage=quay.io/x/y@sha256:fest")
	cs := []podmanMounts{{Image: "laeuft"}}
	cs[0].Config.Labels = map[string]string{"PODMAN_SYSTEMD_UNIT": "app.service"}
	l := findPodLeftovers(pods, m, cs, []podmanImage{
		{ID: "laeuft"},
		{ID: "gestoppt", Names: []string{"docker.io/library/nginx:1"}}, // Pod steht, Image wird gebraucht
		{ID: "fest", Digest: "sha256:fest", History: []string{"quay.io/x/y:1"}},
		{ID: "pause", Names: []string{"localhost/podman-pause:6.0.1-0"}},
		{ID: "alt", History: []string{"docker.io/library/nginx:1"}, Digest: "sha256:alt"},
		{ID: "altbau", History: []string{"localhost/eigen:latest"}},
		{ID: "fremd", Names: []string{"docker.io/library/alpine:3"}},
	}, nil)
	got := map[string]string{}
	for _, im := range l.Images {
		got[im.ID] = im.Name + "|" + strings.Join(im.Stacks, "+")
	}
	want := map[string]string{"alt": "nginx:1|web", "altbau": "localhost/eigen:latest|bau", "fremd": "docker.io/library/alpine:3|"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%v\nerwartet %v", got, want)
	}
	if !reflect.DeepEqual(l.Owners.Images["laeuft"], []string{"web"}) {
		t.Error(l.Owners)
	}
}

// Echte Ausgabe von `podman system df -v` (4.9.3)
func TestParsePodmanDf(t *testing.T) {
	images, volumes := parsePodmanDf(`Images space usage:

REPOSITORY         TAG         IMAGE ID      CREATED             SIZE        SHARED SIZE  UNIQUE SIZE  CONTAINERS
<none>             <none>      a27482fa4968  Less than a second  5.09MB      2MB          3.09MB       0
localhost:5005/pm  1           3bbd7602fa62  2 weeks             6.094MB     0B           6.094MB      1

Containers space usage:

CONTAINER ID  IMAGE         COMMAND     LOCAL VOLUMES  SIZE        CREATED     STATUS      NAMES
0123456789ab  3bbd7602fa62              1              0B          2 weeks     running     app

Local Volumes space usage:

VOLUME NAME  LINKS       SIZE
benannt      0           1.5GB
`)
	if !reflect.DeepEqual(images, map[string]int64{"a27482fa4968": 3_090_000, "3bbd7602fa62": 6_094_000}) {
		t.Error(images)
	}
	if !reflect.DeepEqual(volumes, map[string]int64{"benannt": 1_500_000_000}) {
		t.Error(volumes)
	}
}

// Gegen echtes Podman: DOCKPOSER_TEST_PODMAN=1 (als root). Die Container werden
// nur angelegt, nicht gestartet — das genügt Podman, um Images und Volumes als
// benutzt zu führen.
func TestPodman(t *testing.T) {
	if os.Getenv("DOCKPOSER_TEST_PODMAN") == "" {
		t.Skip("DOCKPOSER_TEST_PODMAN=1 setzen, um gegen echtes Podman zu prüfen")
	}
	const pre = "dockposer-test-"
	cleanup := func() {
		exec.Command("podman", "rm", "-f", pre+"app").Run()
		exec.Command("podman", "volume", "rm", pre+"alt", pre+"neu").Run()
		exec.Command("podman", "rmi", "-f", pre+"img:1").Run()
	}
	cleanup()
	t.Cleanup(cleanup)
	imp := func(content string) string {
		dir := t.TempDir()
		writeTree(t, dir, map[string]string{"x": content})
		sh(t, "", "sh", "-c", "tar -C "+dir+" -c x | podman import -q - "+pre+"img:1")
		return strings.TrimPrefix(sh(t, "", "podman", "image", "inspect", "-f", "{{.Id}}", pre+"img:1"), "sha256:")
	}
	root := t.TempDir()
	file := func(vol string) {
		writeTree(t, root, map[string]string{"web/app.container": "[Container]\nImage=localhost/" + pre + "img:1\nVolume=" + vol + ":/d\n"})
	}
	sc := &podScope{Name: "root", Dir: root, Enabled: true}
	scan := func() (images, volumes []string, l leftovers) {
		l, _, _, err := scanPodLeftovers(context.Background(), sc)
		if err != nil {
			t.Fatal(err)
		}
		for _, im := range l.Images {
			if strings.Contains(im.Name, pre) {
				images = append(images, im.ID)
			}
		}
		for _, v := range l.Volumes {
			if strings.HasPrefix(v.Name, pre) {
				volumes = append(volumes, v.Name)
			}
		}
		sort.Strings(volumes)
		return images, volumes, l
	}

	old := imp("alt")
	sh(t, "", "podman", "volume", "create", pre+"alt")
	file(pre + "alt")
	// Pod gestoppt: kein Container, trotzdem kein Rest
	if im, vol, _ := scan(); len(im)+len(vol) != 0 {
		t.Fatalf("gestoppter Pod: %v %v", im, vol)
	}
	sh(t, "", "podman", "create", "--name", pre+"app", "--network", "none", "--label", "PODMAN_SYSTEMD_UNIT=app.service", "-v", pre+"alt:/d", pre+"img:1", "/x")
	_, _, l := scan()
	if l.Owners.Volumes[pre+"alt"] != "web" || !reflect.DeepEqual(l.Owners.Images[old], []string{"web"}) {
		t.Fatalf("Zuordnung: %+v", l.Owners)
	}
	// Neues Image, neues Volume in der Datei; der alte Container besteht noch
	imp("neu")
	sh(t, "", "podman", "volume", "create", pre+"neu")
	file(pre + "neu")
	req := leftRequest{Images: []string{old}, Volumes: []string{pre + "alt", pre + "neu"}}
	if res, err := deletePodLeftovers(context.Background(), sc, req); err != nil || res.Removed != 0 {
		t.Fatalf("Benutztes gelöscht: %+v %v", res, err)
	}
	sh(t, "", "podman", "rm", "-f", pre+"app")
	im, vol, l := scan()
	if !reflect.DeepEqual(im, []string{old}) || !reflect.DeepEqual(vol, []string{pre + "alt"}) {
		t.Fatalf("Reste: %v %v", im, vol)
	}
	for _, i := range l.Images {
		if i.ID == old && !reflect.DeepEqual(i.Stacks, []string{"web"}) {
			t.Errorf("altes Image ohne Pod: %+v", i)
		}
	}
	rep := podLeftoversReport(context.Background(), sc)
	for _, v := range rep.Volumes {
		if v.Name == pre+"alt" && v.Bytes == nil {
			t.Error("Volume-Größe fehlt")
		}
	}
	res, err := deletePodLeftovers(context.Background(), sc, req)
	if err != nil || res.Removed != 2 || len(res.Failed) != 1 || res.Failed[0].Name != pre+"neu" {
		t.Fatalf("%+v %v", res, err)
	}
	sh(t, "", "podman", "volume", "inspect", pre+"neu")
}
