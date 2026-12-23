package main

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStackFiles(t *testing.T) {
	dir := t.TempDir()
	put := func(name, content string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want := func(files string) {
		t.Helper()
		if got := strings.Join(stackFiles(dir), " "); got != files {
			t.Fatalf("erwartet %q, bekam %q", files, got)
		}
	}
	put("docker-compose.yml", "")
	want("docker-compose.yml")
	put("docker-compose.override.yml", "")
	want("docker-compose.yml docker-compose.override.yml")
	put(".env", "A=1\n# COMPOSE_FILE=x.yml\nCOMPOSE_FILE=\"base.yml:prod.yml\" # zwei\n")
	want("base.yml prod.yml")
}

func TestSSEWriter(t *testing.T) {
	rec := httptest.NewRecorder()
	sw := &sseWriter{w: rec, f: rec}
	sw.Write([]byte("a\revent: exit\rdata: 0\r\nb"))
	sw.Write([]byte("c\n"))
	if got := rec.Body.String(); got != "data: a event: exit data: 0\n\ndata: bc\n\n" {
		t.Fatalf("%q", got)
	}
	for i := 0; i < 100; i++ {
		sw.Write([]byte(strings.Repeat("x", 4096))) // nie ein Zeilenumbruch
	}
	if sw.b.Len() > 2*maxLine {
		t.Fatalf("Puffer wächst unbegrenzt: %d", sw.b.Len())
	}
}
