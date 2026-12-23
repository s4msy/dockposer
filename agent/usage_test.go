package main

import (
	"strings"
	"testing"
)

func TestStackOwners(t *testing.T) {
	ps := strings.Join([]string{
		"immich_server\t/srv/stacks/immich\timmich",
		"alt-web-1\t\tmeinstack",
		"fremd-1\t/opt/fremd\timmich",
		"tief-1\t/srv/stacks/immich/sub\tsub",
	}, "\n")
	got := stackOwners(ps, "/srv/stacks", []string{"immich", "Mein.Stack"})
	if len(got) != 2 || got["immich_server"] != "immich" || got["alt-web-1"] != "Mein.Stack" {
		t.Fatalf("Zuordnung falsch: %v", got)
	}
}

func TestUsageSum(t *testing.T) {
	s := usageSum{}
	k := usageKey{"", "a"}
	s.add(k, statRow{CPUPerc: "1.50%", MemUsage: "100MiB / 2GiB"})
	s.add(k, statRow{CPUPerc: "0.25%", MemUsage: "28MiB / 2GiB"})
	s.add(k, statRow{CPUPerc: "--", MemUsage: "-- / --"}) // Container endet gerade
	if r := s[k]; r.CPU != 1.75 || r.Mem != 128<<20 {
		t.Fatalf("Summe falsch: %+v", *r)
	}
}
