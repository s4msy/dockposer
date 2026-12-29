package main

// Größenangaben von Docker und Podman lesen. (Das frühere Aufräumen steht jetzt
// in leftovers.go.)

import (
	"math"
	"strconv"
	"strings"
)

// „1.234GB", „512.3MB", „0B" → Bytes. Docker mischt Dezimal- und Binärpräfixe
// je nach Ausgabe; für eine Anzeige „ungefähr so viel wird frei" reicht das.
func parseHumanSize(s string) int64 {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0
	}
	units := []struct {
		suffix string
		factor float64
	}{
		{"GiB", 1 << 30}, {"MiB", 1 << 20}, {"KiB", 1 << 10},
		{"GB", 1e9}, {"MB", 1e6}, {"kB", 1e3}, {"KB", 1e3}, {"B", 1},
	}
	for _, u := range units {
		if strings.HasSuffix(s, u.suffix) {
			n, err := strconv.ParseFloat(strings.TrimSpace(strings.TrimSuffix(s, u.suffix)), 64)
			if err != nil {
				return 0
			}
			// Runden statt Abschneiden: 512.3*1e6 ergibt in float64 knapp darunter
			// und würde sonst als 512299999 durchgehen.
			return int64(math.Round(n * u.factor))
		}
	}
	return 0
}
