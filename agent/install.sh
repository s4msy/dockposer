#!/bin/sh
# Dockposer Agent — Installer
#
# Mit Rückfragen geht es einfacher: install.sh im Hauptordner des Repos.
# Dieses Skript nimmt alles als Option und eignet sich für Automatisierung:
#   curl -fsSL https://raw.githubusercontent.com/s4msy/dockposer/main/agent/install.sh | sudo sh -s -- \
#     --token <TOKEN-aus-der-UI> --user user --stacks /home/user/stacks \
#     --listen 192.168.1.24:8720 --editable-files ".env,Caddyfile"
#   (Fork: zusätzlich --base https://…/raw/branch/main)
#
# Fehlende Angaben fragt es ab (funktioniert auch bei curl|sh).
# Erneutes Ausführen aktualisiert den Agent und startet den Dienst neu;
# die bestehende Config (Token, Listen-Adresse, Stacks-Pfad, editierbare
# Dateien, Benutzer) bleibt erhalten, sofern der Wert nicht erneut übergeben wird.
#
# Gebaut wird immer aus dem Quellcode: mit Go, falls installiert, sonst in
# einem Container (Docker oder Podman).
#
# Pods (Podman/Quadlet, ab Podman 6.0):
#   --pods                rootless Pods des --user in ~/.config/containers/systemd
#   --pods-path PFAD      abweichender rootless Quadlet-Pfad
#   --pods-rootful        zusätzlich rootful Pods in /etc/containers/systemd —
#                         der Agent läuft dann als root und wechselt für die
#                         rootless Pods in den --user
#   --no-docker           reiner Podman-Host: kein Stacks-Ordner, kein Docker
#
# Ohne Netzzugriff auf das Repo (Forge hinter Login/SSO): aus einem lokalen
# Checkout bauen — braucht weder --base noch curl zum Repo:
#   git clone ssh://git@git.example.com/OWNER/dockposer.git   # bzw. git pull
#   sudo sh dockposer/agent/install.sh --src dockposer/agent
set -eu

BASE="${DOCKPOSER_BASE:-https://raw.githubusercontent.com/s4msy/dockposer/main}"
TOKEN="${DOCKPOSER_TOKEN:-}"
STACKS="${DOCKPOSER_STACKS:-}"
LISTEN="${DOCKPOSER_LISTEN:-}"
EDITABLE="${DOCKPOSER_EDITABLE_FILES:-}"
RUN_USER="${DOCKPOSER_USER:-}"
PODS=0
PODS_PATH="${DOCKPOSER_PODS:-}"
ROOTFUL=0
ROOTFUL_PATH="/etc/containers/systemd"
NO_DOCKER=0
SRC_DIR=""
BIN_PATH="/usr/local/bin/dockposer-agent"
ENV_FILE="/etc/dockposer-agent.env"
UNIT_FILE="/etc/systemd/system/dockposer-agent.service"

LANGUAGE_IS_DE=0
case "${DOCKPOSER_LANG:-${LC_ALL:-${LC_MESSAGES:-${LANG:-en}}}}" in de*) LANGUAGE_IS_DE=1 ;; esac
# Alle Texte: erst deutsch, dann englisch
t()    { if [ "$LANGUAGE_IS_DE" = 1 ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }
say()  { t "$1" "${2-$1}"; echo; }
warn() { t "WARNUNG: $1" "WARNING: $2" >&2; echo >&2; }
die()  { t "FEHLER: $1" "ERROR: $2" >&2; echo >&2; exit 1; }
# Login-/SSO-Seiten statt Dateien erkennen (kommen mit Status 200, curl -f hilft nicht)
is_html() { head -c 256 "$1" | grep -qi '<!doctype html\|<html'; }

# ── Argumente ──
while [ $# -gt 0 ]; do
	case "$1" in
		--from-source) shift ;; # seit Patch 89 immer so
		--src)    SRC_DIR="$2"; shift 2 ;;
		--base)   BASE="$2"; shift 2 ;;
		--token)  TOKEN="$2"; shift 2 ;;
		--stacks) STACKS="$2"; shift 2 ;;
		--listen) LISTEN="$2"; shift 2 ;;
		--editable-files) EDITABLE="$2"; shift 2 ;;
		--user)   RUN_USER="$2"; shift 2 ;;
		--pods)   PODS=1; shift ;;
		--pods-path) PODS=1; PODS_PATH="$2"; shift 2 ;;
		--pods-rootful) ROOTFUL=1; shift ;;
		--no-docker) NO_DOCKER=1; shift ;;
		*) die "Unbekanntes Argument: $1" "Unknown argument: $1" ;;
	esac
done

# ── Vorbedingungen ──
[ "$(id -u)" = "0" ] || die "Bitte als root ausführen (sudo)." "Please run as root (sudo)."
[ -n "$SRC_DIR" ] || command -v curl >/dev/null || die "curl wird benötigt." "curl is required."
# Bestehende Config: Pods und reiner Podman-Betrieb bleiben beim Update erhalten
if [ -f "$ENV_FILE" ]; then
	if [ -z "$PODS_PATH" ]; then
		PODS_PATH="$(grep '^DOCKPOSER_PODS=' "$ENV_FILE" | cut -d= -f2- || true)"
	fi
	[ -n "$PODS_PATH" ] && PODS=1
	if grep -q '^DOCKPOSER_PODS_ROOT=.' "$ENV_FILE"; then
		ROOTFUL=1
	fi
	if { [ "$PODS" = "1" ] || [ "$ROOTFUL" = "1" ]; } && ! grep -q '^DOCKPOSER_STACKS=.' "$ENV_FILE"; then
		NO_DOCKER=1
	fi
fi
[ "$NO_DOCKER" = "1" ] && [ "$PODS" != "1" ] && [ "$ROOTFUL" != "1" ] && die "--no-docker ohne --pods/--pods-rootful ergibt einen Agent ohne Aufgabe." "--no-docker without --pods/--pods-rootful leaves the agent with nothing to do."

if [ "$NO_DOCKER" != "1" ]; then
	command -v docker >/dev/null || die "Docker ist nicht installiert (für einen reinen Podman-Host: --pods --no-docker)." "Docker is not installed (for a Podman-only host: --pods --no-docker)."
	docker compose version >/dev/null 2>&1 || die "Docker-Compose-Plugin fehlt (docker compose version schlägt fehl)." "The Docker Compose plugin is missing (docker compose version fails)."
fi
if [ "$PODS" = "1" ] || [ "$ROOTFUL" = "1" ]; then
	command -v podman >/dev/null || die "Podman ist nicht installiert." "Podman is not installed."
	podman_version="$(podman version --format '{{.Client.Version}}' 2>/dev/null || true)"
	case "$podman_version" in
		[6-9].*|[1-9][0-9].*) ;;
		*) die "Pods brauchen Podman 6.0 oder neuer (gefunden: ${podman_version:-unbekannt})." "Pods need Podman 6.0 or newer (found: ${podman_version:-unknown})." ;;
	esac
	command -v loginctl >/dev/null || die "loginctl fehlt — Pods brauchen systemd." "loginctl is missing — pods need systemd."
fi
# ── Interaktive Nachfragen (aus /dev/tty, damit curl|sh funktioniert) ──
ask() {
	prompt="$1"; default="${2:-}"
	if [ -n "$default" ]; then printf '%s [%s]: ' "$prompt" "$default" >&2
	else printf '%s: ' "$prompt" >&2; fi
	if read -r answer 2>/dev/null < /dev/tty; then :; else answer=""; fi
	[ -n "$answer" ] && printf '%s' "$answer" || printf '%s' "$default"
}

if [ -n "$SRC_DIR" ]; then
	SRC_DIR="${SRC_DIR%/}"
	[ -f "$SRC_DIR/go.mod" ] && [ -f "$SRC_DIR/main.go" ] \
		|| die "$SRC_DIR ist kein Agent-Quellordner (go.mod/main.go fehlen)." "$SRC_DIR is not the agent source folder (go.mod/main.go missing)."
else
	BASE="${BASE%/}"
fi

existing_token=""
if [ -f "$ENV_FILE" ]; then
	existing_token="$(grep '^DOCKPOSER_TOKEN=' "$ENV_FILE" | cut -d= -f2- || true)"
	if [ -z "$EDITABLE" ]; then
		EDITABLE="$(grep '^DOCKPOSER_EDITABLE_FILES=' "$ENV_FILE" | cut -d= -f2- || true)"
	fi
	# Listen-Adresse und Stacks-Pfad übernehmen. Früher fiel LISTEN bei jedem
	# Update ohne --listen auf 127.0.0.1 zurück — der Agent lief danach, war
	# vom Core aus aber nicht mehr erreichbar.
	if [ -z "$LISTEN" ]; then
		LISTEN="$(grep '^DOCKPOSER_LISTEN=' "$ENV_FILE" | cut -d= -f2- || true)"
		[ -n "$LISTEN" ] && say "Listen-Adresse aus $ENV_FILE übernommen: $LISTEN" "Keeping listen address from $ENV_FILE: $LISTEN"
	fi
	if [ -z "$STACKS" ]; then
		STACKS="$(grep '^DOCKPOSER_STACKS=' "$ENV_FILE" | cut -d= -f2- || true)"
	fi
	# Benutzer aus der bisherigen Einrichtung: bei rootful Pods steht er in der
	# Config, sonst in der systemd-Unit
	if [ -z "$RUN_USER" ]; then
		RUN_USER="$(grep '^DOCKPOSER_PODS_USER=' "$ENV_FILE" | cut -d= -f2- || true)"
		[ -n "$RUN_USER" ] || RUN_USER="$(sed -n 's/^User=//p' "$UNIT_FILE" 2>/dev/null || true)"
		# Bei rootful Pods steht dort immer root — dann lieber nachfragen
		if [ "$ROOTFUL" = 1 ] && [ "$RUN_USER" = root ]; then RUN_USER=""; fi
	fi
fi
[ -n "$LISTEN" ] || LISTEN="127.0.0.1:8720"
[ -n "$EDITABLE" ] || EDITABLE=".env"
if [ -z "$TOKEN" ]; then
	if [ -n "$existing_token" ]; then
		TOKEN="$existing_token"
		say "Bestehendes Token aus $ENV_FILE übernommen." "Keeping the token from $ENV_FILE."
	else
		TOKEN="$(ask "$(t 'Agent-Token (aus der Dockposer-Server-Registrierung)' 'Agent token (from adding the server in Dockposer)')")"
	fi
fi
[ -n "$TOKEN" ] || die "Ohne Token startet der Agent nicht." "The agent does not start without a token."

if [ -z "$RUN_USER" ]; then
	suggested="${SUDO_USER:-}"
	RUN_USER="$(ask "$(t 'Service-User (braucht Docker-Gruppenrechte bzw. besitzt die Pods)' 'Service user (needs docker group rights or owns the pods)')" "$suggested")"
fi
[ -n "$RUN_USER" ] || die "Service-User fehlt." "The service user is missing."
id "$RUN_USER" >/dev/null 2>&1 || die "User $RUN_USER existiert nicht." "User $RUN_USER does not exist."
home_dir="$(getent passwd "$RUN_USER" | cut -d: -f6)"
run_uid="$(id -u "$RUN_USER")"

if [ "$NO_DOCKER" = "1" ]; then
	STACKS=""
else
	if [ -z "$STACKS" ]; then
		STACKS="$(ask "$(t 'Stacks-Pfad' 'Stacks path')" "${home_dir}/stacks")"
	fi
	mkdir -p "$STACKS"
	chown "$RUN_USER" "$STACKS" 2>/dev/null || true
fi

if [ "$PODS" = "1" ]; then
	# Rootless: Die Pods gehören dem Service-User, nie root.
	[ "$run_uid" != "0" ] || die "Pods laufen rootless — bitte einen normalen Benutzer als --user angeben." "Pods run rootless — please pass a regular user as --user."
	[ -n "$PODS_PATH" ] || PODS_PATH="${home_dir}/.config/containers/systemd"
	mkdir -p "$PODS_PATH"
	chown -R "$RUN_USER" "${home_dir}/.config/containers" 2>/dev/null || chown "$RUN_USER" "$PODS_PATH"
	# Linger: Die systemd-Benutzersitzung läuft auch ohne Login — sonst gäbe es
	# nach einem Neustart weder die Pods noch ein `systemctl --user` für den Agent.
	loginctl enable-linger "$RUN_USER"
	say "→ Linger für $RUN_USER aktiviert, Pods unter $PODS_PATH." "→ Lingering enabled for $RUN_USER, pods in $PODS_PATH."
fi
if [ "$ROOTFUL" = "1" ]; then
	mkdir -p "$ROOTFUL_PATH"
	say "→ Rootful Pods unter $ROOTFUL_PATH — der Agent läuft als root." "→ Rootful pods in $ROOTFUL_PATH — the agent runs as root."
fi

if [ "$NO_DOCKER" != "1" ] && ! id -nG "$RUN_USER" | tr ' ' '\n' | grep -qx docker; then
	warn "$RUN_USER ist nicht in der docker-Gruppe." "$RUN_USER is not in the docker group."
	add="$(ask "$(t 'Jetzt hinzufügen? (j/n)' 'Add now? (y/n)')" "$(t j y)")"
	case "$add" in [jJyY]*)
		if usermod -aG docker "$RUN_USER" 2>/dev/null; then
			say "→ $RUN_USER zur docker-Gruppe hinzugefügt." "→ $RUN_USER added to the docker group."
		else
			warn "usermod fehlgeschlagen — bitte manuell prüfen." "usermod failed — please check manually."
		fi ;;
	esac
fi

# ── Bauen ──
src_dir="$(mktemp -d)"
trap 'rm -rf "$src_dir"' EXIT
# Welche Dateien gebraucht werden, steht im Repo (agent/sources.txt) — eine
# hier fest verdrahtete Liste veraltet still, sobald eine Datei dazukommt,
# und der Build scheitert dann auf jedem Server statt beim Entwickeln.
if [ -n "$SRC_DIR" ]; then
	[ -f "$SRC_DIR/sources.txt" ] || die "$SRC_DIR/sources.txt fehlt." "$SRC_DIR/sources.txt is missing."
	cp "$SRC_DIR/sources.txt" "$src_dir/sources.txt"
else
	say "Lade Agent-Quellcode …" "Downloading the agent source …"
	curl -fsSL "$BASE/agent/sources.txt" -o "$src_dir/sources.txt" || die "Download fehlgeschlagen: $BASE/agent/sources.txt" "Download failed: $BASE/agent/sources.txt"
	# Eine Login- oder SSO-Seite kommt mit Status 200 — hier zuerst prüfen,
	# sonst würde ihr HTML als Dateiliste gelesen.
	if is_html "$src_dir/sources.txt"; then
		die "$BASE liefert eine HTML-Seite statt Dateien (Login/SSO?) — Repo nicht anonym lesbar. Alternative: --src mit lokalem Checkout." "$BASE returns an HTML page instead of files (login/SSO?) — the repo is not publicly readable. Alternative: --src with a local checkout."
	fi
fi
for f in $(grep -v '^[[:space:]]*$' "$src_dir/sources.txt" | tr -d '\r'); do
	case "$f" in
		*/*|..*) die "Ungültiger Eintrag in sources.txt: $f" "Invalid entry in sources.txt: $f" ;;
	esac
	if [ -n "$SRC_DIR" ]; then
		cp "$SRC_DIR/$f" "$src_dir/$f" || die "Datei fehlt: $SRC_DIR/$f" "File missing: $SRC_DIR/$f"
	else
		curl -fsSL "$BASE/agent/$f" -o "$src_dir/$f" || die "Download fehlgeschlagen: $BASE/agent/$f" "Download failed: $BASE/agent/$f"
		if is_html "$src_dir/$f"; then
			die "$BASE/agent/$f liefert eine HTML-Seite (Login/SSO?). Alternative: --src mit lokalem Checkout." "$BASE/agent/$f returns an HTML page (login/SSO?). Alternative: --src with a local checkout."
		fi
	fi
done

tmp_bin="$src_dir/dockposer-agent"
GO_IMAGE="docker.io/library/golang:1-alpine"
built=0
if command -v go >/dev/null; then
	say "Baue Agent mit Go …" "Building the agent with Go …"
	if ( cd "$src_dir" && CGO_ENABLED=0 go build -ldflags="-s -w" -o "$tmp_bin" . ); then built=1; fi
fi
# Kein Go oder ein zu altes: im Container bauen, dann muss nichts installiert werden
if [ "$built" = 0 ]; then
	for engine in docker podman; do
		"$engine" info >/dev/null 2>&1 || continue
		say "Baue Agent im Container ($engine) …" "Building the agent in a container ($engine) …"
		had_image=1
		"$engine" image inspect "$GO_IMAGE" >/dev/null 2>&1 || had_image=0
		# label=disable: SELinux ließe den Container sonst nicht an den Temp-Ordner
		if "$engine" run --rm --pull always --security-opt label=disable -v "$src_dir:/src" -w /src \
			-e CGO_ENABLED=0 "$GO_IMAGE" go build -buildvcs=false -ldflags="-s -w" -o /src/dockposer-agent . </dev/null; then built=1; fi
		# Das Go-Image (rund 300 MB) nur behalten, wenn es schon da war
		[ "$had_image" = 1 ] || "$engine" rmi "$GO_IMAGE" >/dev/null 2>&1 || true
		if [ "$built" = 1 ]; then break; fi
	done
fi
[ "$built" = 1 ] || die "Der Agent ließ sich nicht bauen (weder mit Go noch in einem Container)." "Could not build the agent (neither with Go nor in a container)."
install -m 0755 "$tmp_bin" "$BIN_PATH"
command -v restorecon >/dev/null && restorecon "$BIN_PATH" 2>/dev/null || true
installed_version="$("$BIN_PATH" --version 2>/dev/null || echo "?")"
say "→ $BIN_PATH installiert (Version $installed_version)." "→ $BIN_PATH installed (version $installed_version)."

# ── Config ──
umask 077
{
	echo "DOCKPOSER_TOKEN=$TOKEN"
	[ -n "$STACKS" ] && echo "DOCKPOSER_STACKS=$STACKS"
	[ "$PODS" = "1" ] && echo "DOCKPOSER_PODS=$PODS_PATH"
	if [ "$ROOTFUL" = "1" ]; then
		echo "DOCKPOSER_PODS_ROOT=$ROOTFUL_PATH"
		# Agent als root: für die rootless Pods in diesen Benutzer wechseln
		[ "$PODS" = "1" ] && echo "DOCKPOSER_PODS_USER=$RUN_USER"
	fi
	echo "DOCKPOSER_LISTEN=$LISTEN"
	echo "DOCKPOSER_EDITABLE_FILES=$EDITABLE"
} > "$ENV_FILE"
chmod 600 "$ENV_FILE"
say "→ $ENV_FILE geschrieben (chmod 600)." "→ $ENV_FILE written (chmod 600)."

# ── systemd ──
# Härtung je nach Aufgabe. Rootless Podman braucht newuidmap/newgidmap — die
# arbeiten mit Sonderrechten, die NoNewPrivileges unterbindet. Außerdem
# schreibt Podman unter ~/.local/share/containers und /run/user/<uid>.
SERVICE_USER="$RUN_USER"
if [ "$ROOTFUL" = "1" ]; then
	# Rootful Podman braucht root. Für rootless Pods wechselt der Agent pro
	# Befehl selbst in den Benutzer (inkl. XDG_RUNTIME_DIR/DBUS).
	SERVICE_USER="root"
	HARDENING="# Pods (rootful + rootless): ohne NoNewPrivileges (newuidmap), /etc nur
# im Quadlet-Pfad beschreibbar.
ProtectSystem=full
ReadWritePaths=$ROOTFUL_PATH
PrivateTmp=true"
	USER_SESSION=""
	USER_DEPS=""
	if [ "$PODS" = "1" ]; then
		USER_DEPS="After=user@$run_uid.service
Wants=user@$run_uid.service"
	fi
elif [ "$PODS" = "1" ]; then
	HARDENING="# Pods (rootless Podman): newuidmap braucht Sonderrechte, deshalb ohne
# NoNewPrivileges. ProtectSystem=full hält /usr, /boot und /etc schreibgeschützt.
ProtectSystem=full
PrivateTmp=true"
	USER_SESSION="# Zugriff auf die systemd-Sitzung des Benutzers (systemctl --user, Podman)
Environment=XDG_RUNTIME_DIR=/run/user/$run_uid
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$run_uid/bus"
	USER_DEPS="After=user@$run_uid.service
Wants=user@$run_uid.service"
else
	HARDENING="NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$STACKS
PrivateTmp=true"
	USER_SESSION=""
	USER_DEPS=""
fi
cat > "$UNIT_FILE" << UNITEOF
[Unit]
Description=Dockposer Agent
After=docker.service
# Wants statt Requires: Mit Requires stoppt systemd den Agent bei jedem
# Docker-Neustart (Paket-Update) mit — ein sauberer Stopp, kein Fehler, also
# greift auch kein Restart. Der Agent kommt mit fehlendem Docker selbst
# zurecht und meldet das dem Core.
Wants=docker.service
$USER_DEPS

[Service]
Type=simple
User=$SERVICE_USER
EnvironmentFile=$ENV_FILE
$USER_SESSION
ExecStart=$BIN_PATH
Restart=always
RestartSec=5

# Härtung
$HARDENING

[Install]
WantedBy=multi-user.target
UNITEOF

if command -v systemctl >/dev/null && [ -d /run/systemd/system ]; then
	systemctl daemon-reload
	systemctl enable dockposer-agent >/dev/null 2>&1 || true
	# WICHTIG: restart statt "enable --now". Läuft der Dienst bereits, würde
	# "enable --now" nichts tun — das neue Binary läge auf der Platte, während
	# der alte Prozess weiterläuft.
	systemctl restart dockposer-agent
	sleep 1
	if systemctl is-active --quiet dockposer-agent; then
		running_version="$(curl -fsS -m 3 -H "Authorization: Bearer $TOKEN" "http://$LISTEN/v1/health" 2>/dev/null \
			| sed -n 's/.*"version":"\([^"]*\)".*/\1/p')"
		if [ -n "$running_version" ]; then
			say "→ Dienst läuft (aktive Version: $running_version)." "→ Service is running (active version: $running_version)."
		else
			say "→ Dienst läuft." "→ Service is running."
		fi
	else
		warn "Dienst gestartet, aber nicht aktiv — journalctl -u dockposer-agent prüfen." "Service started but not active — check journalctl -u dockposer-agent."
	fi
	# Health-Check gegen den lokalen Listen-Port
	if curl -fsS -m 3 -H "Authorization: Bearer $TOKEN" "http://$LISTEN/v1/health" >/dev/null 2>&1; then
		say "→ Health-Check OK." "→ Health check OK."
	else
		warn "Health-Check auf http://$LISTEN noch nicht erreichbar — ggf. ein paar Sekunden warten." "Health check on http://$LISTEN not reachable yet — it may take a few seconds."
	fi
else
	warn "Kein systemd erkannt — Unit liegt unter $UNIT_FILE, Start manuell: $BIN_PATH (mit ENV aus $ENV_FILE)." "No systemd found — the unit is at $UNIT_FILE, start manually: $BIN_PATH (with the env from $ENV_FILE)."
fi

case "$LISTEN" in
	127.*|localhost*)
		say "Hinweis: Der Agent lauscht nur auf $LISTEN und ist von anderen Rechnern nicht erreichbar. Ändern: erneut ausführen mit --listen <ip>:8720" \
			"Note: the agent only listens on $LISTEN and cannot be reached from other machines. To change this, run again with --listen <ip>:8720"
		;;
esac
