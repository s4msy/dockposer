package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestOtherDirs(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "stacks", "web")
	os.MkdirAll(dir, 0o755)
	os.Symlink(filepath.Join(base, "stacks"), filepath.Join(base, "link"))
	got := otherDirs(dir, []string{dir, dir + "/", filepath.Join(base, "link", "web"), "", "/opt/docker/web", "/opt/docker/web"})
	if !reflect.DeepEqual(got, []string{"/opt/docker/web"}) {
		t.Fatalf("%v", got)
	}
}
