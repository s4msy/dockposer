package main

// Schutz vor Containern aus einem anderen Ordner.
//
// Compose ordnet Container über den Projektnamen zu, nicht über den Ordner.
// Liegt derselbe Stack zweimal auf dem Server (Umzug, anderes Verwaltungs-
// werkzeug), übernimmt ein `up` von hier die Container von dort — und relative
// Volumes wie ./data zeigen danach auf den hiesigen, womöglich leeren oder
// veralteten Ordner. Die Anwendung startet dann scheinbar ohne Daten.

import (
	"context"
	"net/http"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// foreignDirs: Ordner außer dir, aus denen Container dieses Projekts stammen.
func foreignDirs(ctx context.Context, dir string) []string {
	ids, err := run(ctx, dir, 20*time.Second, "docker", "compose", "ps", "--all", "--quiet")
	if err != nil {
		return nil // z. B. ungültige compose.yaml — der eigentliche Befehl meldet das
	}
	args := []string{"inspect", "--format", `{{index .Config.Labels "com.docker.compose.project.working_dir"}}`}
	fields := strings.Fields(ids)
	if len(fields) == 0 {
		return nil
	}
	out, err := run(ctx, "", 20*time.Second, "docker", append(args, fields...)...)
	if err != nil {
		return nil
	}
	return otherDirs(dir, nonEmptyLines(out))
}

func otherDirs(dir string, workdirs []string) []string {
	// Derselbe Ordner kann über einen Symlink anders heißen
	real := func(p string) string {
		p = filepath.Clean(p)
		if r, err := filepath.EvalSymlinks(p); err == nil {
			return r
		}
		return p
	}
	own := real(dir)
	seen := map[string]bool{}
	var others []string
	for _, w := range workdirs {
		w = strings.TrimSpace(w)
		if w == "" || seen[w] || real(w) == own {
			continue
		}
		seen[w] = true
		others = append(others, w)
	}
	sort.Strings(others)
	return others
}

// refuseForeign bricht Aktionen ab, die Container ersetzen oder entfernen.
func refuseForeign(w http.ResponseWriter, r *http.Request, dir string) bool {
	others := foreignDirs(r.Context(), dir)
	if len(others) == 0 {
		return false
	}
	httpErr(w, 409, "Container dieses Stacks laufen aus "+strings.Join(others, ", ")+
		". Von hier aus würden sie mit den Daten aus "+dir+" neu gestartet. Erst zusammenführen, dann hier starten.")
	return true
}
