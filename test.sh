#!/bin/sh
# Alles, was vor einer Auslieferung laufen muss. Bricht beim ersten Fehler ab.
#   CHROME_PATH=/usr/bin/chromium   vorhandenen Browser nutzen
#   DOCKPOSER_TEST_DOCKER=1         Agent zusätzlich gegen echtes Docker prüfen
#   DOCKPOSER_TEST_PODMAN=1         dasselbe mit Podman (als root)
set -e
cd "$(dirname "$0")"

sh -n install.sh && sh -n agent/install.sh

echo "── Agent ──"
(cd agent && test -z "$(gofmt -l .)" && go vet ./... && go test -count=1 ./...)

echo "── Core ──"
cd core
npm run check
npm run check:contrast
npm run test:unit
npm run build
npm run test:e2e
