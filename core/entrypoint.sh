#!/bin/sh
set -e
# Der Container startet als root, damit ein vorhandener data-Ordner (früher
# root) einmal übergeben werden kann. Die Anwendung selbst läuft als "node".
if [ "$(id -u)" = "0" ]; then
	if chown -R node:node /app/data 2>/dev/null; then
		exec su-exec node sh "$0"
	fi
	echo "Hinweis: /app/data lässt sich nicht an den Benutzer node (1000) übergeben, laufe als root weiter."
fi
echo "Running database migrations..."
node migrate.js
echo "Starting application..."
exec node build
