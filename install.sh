#!/bin/sh
# Dockposer — Einrichtung und Update / setup and update
#
#   curl -fsSL https://raw.githubusercontent.com/s4msy/dockposer/main/install.sh | sudo sh
#
# Fragt alles Nötige ab. Aus einem geklonten Repo gestartet, nutzt es dieses.
#   sudo sh install.sh [core|agent] [--token TOKEN]
#
# DOCKPOSER_REPO  anderes Repo (Fork)
# DOCKPOSER_DIR   Ordner für den Core (Standard: /opt/dockposer)
# DOCKPOSER_LANG  de oder en (Standard: Sprache des Systems)
#
# Ohne Rückfragen, für Automatisierung: agent/install.sh mit seinen Optionen.
set -eu

REPO="${DOCKPOSER_REPO:-https://github.com/s4msy/dockposer}"
DIR="${DOCKPOSER_DIR:-/opt/dockposer}"
TTY="${DOCKPOSER_TTY:-/dev/tty}" # die Tests ersetzen das durch eine Datei
AGENT_ENV="${DOCKPOSER_AGENT_ENV:-/etc/dockposer-agent.env}"

DOCKPOSER_LANG="${DOCKPOSER_LANG:-${LC_ALL:-${LC_MESSAGES:-${LANG:-en}}}}"
case "$DOCKPOSER_LANG" in de*) DOCKPOSER_LANG=de ;; *) DOCKPOSER_LANG=en ;; esac
export DOCKPOSER_LANG

# ── Ausgabe und Fragen ──
t()    { if [ "$DOCKPOSER_LANG" = de ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }
say()  { t "$1" "${2-$1}"; echo; }
note() { t "  ! $1" "  ! $2" >&2; echo >&2; }
die()  { t "FEHLER: $1" "ERROR: $2" >&2; echo >&2; exit 1; }

# ask FRAGE_DE FRAGE_EN [VORGABE] → $answer
ask() {
	t "$1" "$2" >&2
	[ -z "${3-}" ] || printf ' [%s]' "$3" >&2
	printf ': ' >&2
	read -r answer <&3 || die "Eingabe abgebrochen." "Input aborted."
	# Leerzeichen am Rand kommen beim Einfügen leicht mit
	answer="$(printf '%s' "$answer" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
	[ -n "$answer" ] || answer="${3-}"
}
# yes FRAGE_DE FRAGE_EN VORGABE(j|n)
yes() {
	if [ "$3" = j ]; then hint="$(t J/n Y/n)"; else hint="$(t j/N y/N)"; fi
	while :; do
		ask "$1 ($hint)" "$2 ($hint)"
		case "${answer:-$3}" in [jJyY]*) return 0 ;; [nN]*) return 1 ;; esac
	done
}
# choose ANZAHL VORGABE → $answer
choose() {
	while :; do
		ask "Auswahl" "Choice" "$2"
		case "$answer" in *[!0-9]* | '') ;; *) if [ "$answer" -ge 1 ] && [ "$answer" -le "$1" ]; then return; fi ;; esac
	done
}

# ── Helfer ──
secret() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
has()    { command -v "$1" >/dev/null 2>&1; }
port_used() { has ss && [ -n "$(ss -ltnH "sport = :$1" 2>/dev/null)" ]; }
value_of()  { sed -n "s/^$2=//p" "$1" 2>/dev/null | head -n 1; }

need_git() {
	has git && return
	yes "git fehlt. Jetzt installieren?" "git is missing. Install it now?" j || die "Ohne git geht es nicht." "git is required."
	if has apt-get; then apt-get update -q && apt-get install -yq git
	elif has dnf; then dnf install -yq git
	elif has pacman; then pacman -Sy --noconfirm git
	elif has zypper; then zypper -n install git
	elif has apk; then apk add git
	fi </dev/null >&2 || true
	has git || die "git ließ sich nicht installieren." "Could not install git."
}

need_docker() {
	has docker || die "Docker fehlt. Anleitung: https://docs.docker.com/engine/install/" "Docker is missing. See https://docs.docker.com/engine/install/"
	docker compose version >/dev/null 2>&1 || die "Das Compose-Plugin fehlt (docker compose). Anleitung: https://docs.docker.com/compose/install/linux/" "The Compose plugin is missing (docker compose). See https://docs.docker.com/compose/install/linux/"
	docker info >/dev/null 2>&1 || die "Docker läuft nicht: systemctl start docker" "Docker is not running: systemctl start docker"
}

user_home() { getent passwd "$1" | cut -d: -f6; }

# Wo liegen die Stacks? Laufende Compose-Projekte wissen es am besten.
guess_stacks() {
	guess="$(docker ps -a --format '{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null \
		| sort -u | sed -n 's|^\(/.*\)/[^/]*$|\1|p' | sort | uniq -c | sort -rn | sed -n '1s/^ *[0-9]* //p')"
	if [ -n "$guess" ] && [ -d "$guess" ]; then printf '%s' "$guess"; return; fi
	home="$(user_home "${1:-root}")"
	if [ ! -d "$home/stacks" ] && [ -d /opt/stacks ]; then printf /opt/stacks; else printf '%s' "$home/stacks"; fi
}

is_stack() { [ -f "$1/compose.yaml" ] || [ -f "$1/compose.yml" ] || [ -f "$1/docker-compose.yaml" ] || [ -f "$1/docker-compose.yml" ]; }

# ask_stacks VORGABE BENUTZER → $stacks
ask_stacks() {
	default="$1"
	say "" ""
	say "Wo liegen deine Stacks? Gemeint ist der Ordner, in dem jeder Stack einen eigenen Unterordner mit seiner Compose-Datei hat." \
		"Where are your stacks? This is the folder that holds one subfolder per stack, each with its compose file."
	while :; do
		ask "Ordner" "Folder" "$default"
		# Die Tilde ist hier wörtlich gemeint: So tippen es die Leute ein
		# shellcheck disable=SC2088
		case "$answer" in "~" | "~/"*) answer="$(user_home "$2")${answer#\~}" ;; esac
		stacks="${answer%/}"
		case "$stacks" in
			/?*) ;;
			*) note "Bitte den vollständigen Pfad angeben, z. B. /home/user/stacks." "Please enter the full path, e.g. /home/user/stacks."; continue ;;
		esac
		case "$stacks" in *[:\$\"\'\\\#[:space:]]* | */../* | */..) note "Leerzeichen und Sonderzeichen gehen hier nicht." "Spaces and special characters do not work here."; continue ;; esac
		if is_stack "$stacks"; then
			note "Das ist selbst ein Stack. Gemeint ist der Ordner darüber." "This is a stack itself. Enter the folder above it."
			default="${stacks%/*}"
			continue
		fi
		if [ ! -d "$stacks" ]; then
			yes "$stacks gibt es nicht. Anlegen?" "$stacks does not exist. Create it?" j || continue
			mkdir -p "$stacks"
			chown "$2" "$stacks" 2>/dev/null || true
		fi
		count=0
		for d in "$stacks"/*/; do if is_stack "${d%/}"; then count=$((count + 1)); fi; done
		say "→ Gefundene Stacks: $count" "→ Stacks found: $count"
		return
	done
}

# ── Core ──
install_core() {
	need_docker
	running="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' dockposer 2>/dev/null || true)"
	if [ -n "$LOCAL" ]; then DIR="$LOCAL"; fi
	if [ -n "$running" ] && [ "$running" != "$DIR/core" ]; then
		die "Dockposer läuft hier schon aus $running. Aktualisieren: cd $running && git pull && docker compose up -d --build" \
			"Dockposer already runs here from $running. To update: cd $running && git pull && docker compose up -d --build"
	fi
	if [ -z "$LOCAL" ]; then
		need_git
		if [ -d "$DIR/.git" ]; then
			say "Hole die aktuelle Version …" "Fetching the current version …"
			git -C "$DIR" pull -q --ff-only || die "git pull in $DIR ist gescheitert." "git pull in $DIR failed."
		else
			[ -z "$(ls -A "$DIR" 2>/dev/null)" ] || die "$DIR ist nicht leer. Anderer Ordner: DOCKPOSER_DIR=/pfad" "$DIR is not empty. Use another folder: DOCKPOSER_DIR=/path"
			say "Lade Dockposer nach $DIR …" "Downloading Dockposer to $DIR …"
			git clone -q --depth 1 "$REPO" "$DIR" || die "Download gescheitert: $REPO" "Download failed: $REPO"
		fi
	fi
	cd "$DIR/core"

	if [ -f .env ]; then
		# Nie überschreiben: Mit einem neuen ENCRYPTION_KEY wären alle gespeicherten Zugänge verloren
		say "→ Bereits eingerichtet, $DIR/core/.env bleibt unverändert." "→ Already set up, $DIR/core/.env stays as it is."
		first=0
	else
		first=1
		ask_stacks "$(guess_stacks "${SUDO_USER:-root}")" "${SUDO_USER:-root}"

		port=3000
		while port_used "$port"; do port=$((port + 1)); done
		[ "$port" = 3000 ] || say "→ Port 3000 ist belegt, nehme $port." "→ Port 3000 is taken, using $port."

		say "" ""
		say "Unter welcher Adresse willst du Dockposer öffnen? Mit eigener Domain über deinen Reverse-Proxy, z. B. dockposer.example.com. Zum Ausprobieren einfach Enter." \
			"Which address will you open Dockposer at? With your own domain behind your reverse proxy, e.g. dockposer.example.com. Just press Enter to try it out."
		while :; do
			ask "Adresse" "Address" "http://localhost:$port"
			origin="${answer%/}"
			case "$origin" in *://*) ;; *) origin="https://$origin" ;; esac
			case "$origin" in
				http://localhost | http://localhost:*) ;;
				http://*) note "Ohne HTTPS funktionieren Anmeldung und Push nicht. Bitte https://… angeben." "Login and push do not work without HTTPS. Please enter https://…"; continue ;;
			esac
			if printf '%s' "$origin" | grep -Eq '^https?://[A-Za-z0-9.-]+(:[0-9]+)?$'; then break; fi
			note "Bitte nur die Adresse ohne Pfad, z. B. https://dockposer.example.com." "Please enter the address without a path, e.g. https://dockposer.example.com."
		done

		zone="$(cat /etc/timezone 2>/dev/null || readlink /etc/localtime 2>/dev/null | sed 's|.*/zoneinfo/||' || true)"
		(
			umask 077
			cat > .env <<ENV
# $(t "Erzeugt von install.sh. Alle Einstellungen: .env.example" "Created by install.sh. All settings: .env.example")
ORIGIN=$origin
CORE_LISTEN=127.0.0.1:$port
SESSION_SECRET=$(secret)
# $(t "Aufheben! Ohne diesen Schlüssel sind gespeicherte Zugänge verloren." "Keep this! Stored credentials are lost without this key.")
ENCRYPTION_KEY=$(secret)
TZ=${zone:-UTC}

# $(t "Dieser Server" "This server")
STACKS_PATH=$stacks
EDITABLE_FILES=.env
LOCAL_AGENT_TOKEN=$(secret)
LOCAL_SERVER_NAME=$(uname -n | cut -d. -f1)
ENV
		)
		# Im eigenen Checkout gehört die Datei dem Besitzer des Ordners, nicht root
		chown "$(stat -c %u:%g .)" .env
	fi

	say "" ""
	say "Baue und starte Dockposer. Das dauert beim ersten Mal einige Minuten …" "Building and starting Dockposer. The first time takes a few minutes …"
	{ docker compose build --pull && docker compose up -d; } </dev/null ||
		die "Der Start ist gescheitert, siehe oben. Danach einfach noch einmal ausführen." "Start failed, see above. Run this again once fixed."

	listen="$(value_of .env CORE_LISTEN)"
	listen="${listen:-127.0.0.1:3000}"
	origin="$(value_of .env ORIGIN)"
	i=0
	until curl -fsS -m 2 -o /dev/null "http://$listen/login" 2>/dev/null; do
		i=$((i + 1))
		[ "$i" -lt 30 ] || die "Dockposer antwortet nicht. Protokoll: cd $DIR/core && docker compose logs dockposer" "Dockposer does not respond. Logs: cd $DIR/core && docker compose logs dockposer"
		sleep 1
	done

	say "" ""
	say "✓ Dockposer läuft." "✓ Dockposer is running."
	[ "$first" = 1 ] || return 0
	say "" ""
	case "$origin" in
		http://localhost*)
			say "Öffne $origin und lege dein Konto an." "Open $origin and create your account."
			say "Läuft Dockposer auf einem anderen Rechner, zuerst dort: ssh -L ${listen##*:}:$listen user@$(uname -n)" "If Dockposer runs on another machine, first run: ssh -L ${listen##*:}:$listen user@$(uname -n)"
			;;
		*)
			say "1. Leite ${origin#https://} in deinem Reverse-Proxy auf $listen. Mit Caddy:" "1. Point ${origin#https://} at $listen in your reverse proxy. With Caddy:"
			printf '\n     %s {\n         reverse_proxy %s\n     }\n\n' "${origin#https://}" "$listen"
			say "   Läuft der Proxy im Container oder auf einem anderen Rechner: CORE_LISTEN in $DIR/core/.env anpassen, dann docker compose up -d." \
				"   If the proxy runs in a container or on another machine, change CORE_LISTEN in $DIR/core/.env, then docker compose up -d."
			say "2. Öffne $origin und lege gleich dein Konto an. Bis dahin kann das jeder, der die Adresse kennt." \
				"2. Open $origin and create your account right away. Until then, anyone who knows the address can."
			;;
	esac
	say "" ""
	say "Dieser Server ist schon eingetragen. Für weitere Server dort dieses Skript ausführen und Agent wählen." \
		"This server is already registered. For more servers, run this script there and choose Agent."
}

# ── Agent ──
is_private() {
	case "$1" in
		10.* | 192.168.* | 127.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].*) return 0 ;;
		100.6[4-9].* | 100.[7-9][0-9].* | 100.1[01][0-9].* | 100.12[0-7].*) return 0 ;; # Tailscale & Co.
	esac
	return 1
}
is_ip() { printf '%s' "$1" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$'; }

# Adresse, unter der der Core den Agent erreicht → $ip, $iface
ask_ip() {
	# Netze von Docker, Podman und virtuellen Maschinen führen nicht nach außen
	addrs="$(ip -o -4 addr show up scope global 2>/dev/null | awk '$2 !~ /^(docker|br-|veth|podman|cni|virbr)/ { sub("/.*", "", $4); print $4, $2 }')"
	# Ohne iproute2: nur die Adressen
	[ -n "$addrs" ] || addrs="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9.]+$' | grep -v '^172\.17\.' || true)"
	say "" ""
	say "Unter welcher Adresse erreicht der Dockposer-Core diesen Server? Am besten VPN oder Heimnetz." \
		"At which address does the Dockposer core reach this server? VPN or LAN is best."
	n=0
	default=""
	while read -r a dev; do
		[ -n "$a" ] || continue
		n=$((n + 1))
		if is_private "$a"; then
			printf '  %s) %s%s\n' "$n" "$a" "${dev:+ ($dev)}"
			[ -n "$default" ] || default="$n"
		else
			printf '  %s) %s (%s%s)\n' "$n" "$a" "${dev:+$dev, }" "$(t öffentlich public)"
		fi
		# Bisherige Einstellung vorschlagen
		if [ "$a" = "$1" ]; then current="$n"; fi
	done <<LIST
$addrs
LIST
	n=$((n + 1))
	printf '  %s) 127.0.0.1 (%s)\n' "$n" "$(t "nur dieser Server, z. B. hinter eigenem Proxy" "this server only, e.g. behind your own proxy")"
	[ "$1" != 127.0.0.1 ] || current="$n"
	while :; do
		ask "Nummer oder IP-Adresse" "Number or IP address" "${current:-${default:-$n}}"
		ip="$answer"
		if ! is_ip "$ip"; then
			case "$ip" in *[!0-9]* | '') continue ;; esac
			if [ "$ip" = "$n" ]; then ip=127.0.0.1; else ip="$(printf '%s\n' "$addrs" | sed -n "${ip}{s/ .*//;p;}")"; fi
			[ -n "$ip" ] || continue
		fi
		iface="$(printf '%s\n' "$addrs" | awk -v ip="$ip" '$1 == ip { print $2; exit }')"
		if ! is_private "$ip"; then
			note "Über diese Adresse geht der Zugang unverschlüsselt durchs Internet. Wer ihn mitliest, kontrolliert den Server." \
				"Over this address, credentials cross the internet unencrypted. Anyone who intercepts them controls the server."
			yes "Trotzdem verwenden?" "Use it anyway?" n || continue
		fi
		return
	done
}

open_firewall() { # IP PORT INTERFACE
	case "$1" in 127.*) return 0 ;; esac
	if has firewall-cmd && firewall-cmd --state >/dev/null 2>&1; then fw=firewalld
	elif has ufw && ufw status 2>/dev/null | grep -q '^Status: active'; then fw=ufw
	else return 0; fi
	say "" ""
	say "Die Firewall ($fw) ist aktiv. Mit welcher IP-Adresse kommt der Core hier an? Nur sie wird für Port $2 freigegeben. Enter überspringt das." \
		"The firewall ($fw) is active. Which IP address does the core connect from? Only that one is allowed on port $2. Press Enter to skip."
	while :; do
		ask "IP des Cores" "Core IP"
		[ -n "$answer" ] || return 0
		if is_ip "$answer"; then break; fi
	done
	if [ "$fw" = ufw ]; then
		ufw allow from "$answer" to any port "$2" proto tcp >/dev/null
	else
		zone="$(firewall-cmd --get-zone-of-interface="$3" 2>/dev/null || firewall-cmd --get-default-zone)"
		firewall-cmd -q --permanent --zone="$zone" --add-rich-rule="rule family=ipv4 source address=$answer/32 port port=$2 protocol=tcp accept" && firewall-cmd -q --reload
	fi || { note "Freigabe gescheitert, bitte von Hand eintragen." "Could not add the rule, please add it manually."; return 0; }
	say "→ Freigegeben für $answer." "→ Allowed for $answer."
}

agent_source() { # → $src
	if [ -n "$LOCAL" ]; then src="$LOCAL/agent"; return; fi
	need_git
	tmp="$(mktemp -d)"
	trap 'rm -rf "$tmp"' EXIT
	say "Lade Dockposer …" "Downloading Dockposer …"
	git clone -q --depth 1 "$REPO" "$tmp/dockposer" || die "Download gescheitert: $REPO" "Download failed: $REPO"
	src="$tmp/dockposer/agent"
}

install_agent() {
	if [ -f "$AGENT_ENV" ] && [ -z "$token" ]; then
		say "" ""
		say "Hier läuft schon ein Agent. Was möchtest du tun?" "An agent already runs here. What would you like to do?"
		say "  1) Aktualisieren, Einstellungen behalten" "  1) Update it, keep the settings"
		say "  2) Einstellungen ändern" "  2) Change settings"
		choose 2 1
		if [ "$answer" = 1 ]; then
			agent_source
			sh "$src/install.sh" --src "$src"
			return
		fi
	elif has docker && [ -n "$(docker ps -q --filter 'name=^dockposer-agent$' 2>/dev/null)" ]; then
		note "Auf diesem Server läuft der Core, er bringt für Docker schon einen Agent mit." "The core runs on this server and already includes an agent for Docker."
		yes "Trotzdem einen zweiten einrichten (nur für Podman-Pods sinnvoll)?" "Set up a second one anyway (only useful for Podman pods)?" n || exit 0
	fi

	# Was gibt es hier?
	docker_ok=0
	pods_ok=0
	if has docker && docker compose version >/dev/null 2>&1; then docker_ok=1; fi
	if has podman && has loginctl; then
		podman_version="$(podman version --format '{{.Client.Version}}' 2>/dev/null || true)"
		case "$podman_version" in
			[6-9].* | [1-9][0-9].*) pods_ok=1 ;;
			?*) say "Podman $podman_version ist zu alt für Pods, nötig ist 6.0." "Podman $podman_version is too old for pods, 6.0 is required." ;;
		esac
	fi
	kind=1
	case "$docker_ok$pods_ok" in
		00) die "Weder Docker mit Compose-Plugin noch Podman ab 6.0 gefunden. Docker: https://docs.docker.com/engine/install/" "Found neither Docker with the Compose plugin nor Podman 6.0 or newer. Docker: https://docs.docker.com/engine/install/" ;;
		01) kind=2 ;;
		11)
			say "" ""
			say "Was soll Dockposer hier verwalten?" "What should Dockposer manage here?"
			say "  1) Docker-Stacks" "  1) Docker stacks"
			say "  2) Podman-Pods" "  2) Podman pods"
			say "  3) Beides" "  3) Both"
			choose 3 3
			kind="$answer"
			;;
	esac

	say "" ""
	while :; do
		if [ "$kind" = 1 ]; then ask "Benutzer, dem die Stacks gehören" "User who owns the stacks" "${SUDO_USER:-}"
		else ask "Benutzer, dem die Pods gehören (nicht root)" "User who owns the pods (not root)" "${SUDO_USER:-}"; fi
		user="$answer"
		# id nimmt auch Nummern — „1“ wäre sonst der Systembenutzer daemon
		if [ -z "$user" ] || [ "$(id -un "$user" 2>/dev/null)" != "$user" ]; then note "Diesen Benutzer gibt es nicht." "No such user."; continue; fi
		if [ "$kind" != 1 ] && [ "$(id -u "$user")" = 0 ]; then note "Pods laufen ohne root. Bitte einen normalen Benutzer angeben." "Pods run without root. Please enter a regular user."; continue; fi
		break
	done

	set -- --user "$user"
	if [ "$kind" != 1 ]; then
		set -- "$@" --pods
		if yes "Auch Pods von root verwalten (/etc/containers/systemd)? Der Agent läuft dann als root." "Also manage root's pods (/etc/containers/systemd)? The agent then runs as root." n; then set -- "$@" --pods-rootful; fi
	fi
	stacks=""
	if [ "$kind" = 2 ]; then
		set -- "$@" --no-docker
	else
		old="$(value_of "$AGENT_ENV" DOCKPOSER_STACKS)"
		ask_stacks "${old:-$(guess_stacks "$user")}" "$user"
		set -- "$@" --stacks "$stacks"
	fi

	old="$(value_of "$AGENT_ENV" DOCKPOSER_LISTEN)"
	current=""
	ask_ip "${old%:*}"
	old_port="${old##*:}"
	while :; do
		ask "Port" "Port" "${old_port:-8720}"
		port="$answer"
		case "$port" in *[!0-9]* | '' | ??????*) continue ;; esac
		if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then continue; fi
		if [ "$port" != "$old_port" ] && port_used "$port"; then note "Port $port ist belegt." "Port $port is taken."; continue; fi
		break
	done
	set -- "$@" --listen "$ip:$port"

	say "" ""
	say "Welche Dateien neben der Compose-Datei darf man im Browser bearbeiten? Mehrere mit Komma, z. B. .env,Caddyfile,*.conf" \
		"Which files besides the compose file may be edited in the browser? Separate with commas, e.g. .env,Caddyfile,*.conf"
	old="$(value_of "$AGENT_ENV" DOCKPOSER_EDITABLE_FILES)"
	ask "Dateien" "Files" "${old:-.env}"
	set -- "$@" --editable-files "$(printf '%s' "$answer" | tr -d ' ')"

	generated=0
	if [ -z "$token" ]; then
		old="$(value_of "$AGENT_ENV" DOCKPOSER_TOKEN)"
		say "" ""
		if [ -n "$old" ]; then
			say "Token aus Dockposer (Einstellungen → Server). Enter behält das bisherige." "Token from Dockposer (Settings → Servers). Press Enter to keep the current one."
		else
			say "Token aus Dockposer (Einstellungen → Server hinzufügen). Noch keins? Enter erzeugt eins." "Token from Dockposer (Settings → Add server). None yet? Press Enter to create one."
		fi
		while :; do
			ask "Token" "Token"
			token="$answer"
			if [ -z "$token" ]; then
				token="$old"
				if [ -z "$token" ]; then token="$(secret)"; generated=1; fi
				break
			fi
			if valid_token "$token"; then break; fi
			note "Ein Token hat 64 Zeichen (0-9, a-f)." "A token has 64 characters (0-9, a-f)."
		done
	fi

	agent_source
	say "" ""
	DOCKPOSER_TOKEN="$token" sh "$src/install.sh" --src "$src" "$@"
	open_firewall "$ip" "$port" "$iface"

	say "" ""
	say "Trage den Server jetzt in Dockposer ein (Einstellungen → Server):" "Now add the server in Dockposer (Settings → Servers):"
	say "  Agent-URL:   http://$ip:$port" "  Agent URL:   http://$ip:$port"
	[ -z "$stacks" ] || say "  Stacks-Pfad: $stacks" "  Stacks path: $stacks"
	if [ "$generated" = 1 ]; then say "  Token:       $token" "  Token:       $token"; else say "  Token:       das eben verwendete" "  Token:       the one you just used"; fi
}

valid_token() { printf '%s' "$1" | grep -Eqi '^[0-9a-f]{64}$'; }

# In einer Funktion, damit ein abgebrochener Download nichts halb ausführt
main() {
	what=""
	token=""
	while [ $# -gt 0 ]; do
		case "$1" in
			core | agent) what="$1"; shift ;;
			--token) [ $# -ge 2 ] || die "--token braucht einen Wert." "--token needs a value."; token="$2"; shift 2 ;;
			*) die "Unbekannte Angabe: $1" "Unknown argument: $1" ;;
		esac
	done
	if [ -n "$token" ]; then valid_token "$token" || die "Ein Token hat 64 Zeichen (0-9, a-f)." "A token has 64 characters (0-9, a-f)."; fi
	[ "$(id -u)" = 0 ] || die "Bitte mit sudo ausführen." "Please run this with sudo."
	has curl || die "curl fehlt." "curl is missing."
	( : <"$TTY" ) 2>/dev/null || die "Kein Terminal für Rückfragen. Ohne Rückfragen: agent/install.sh bzw. README." "No terminal for questions. For unattended setup see agent/install.sh and the README."
	exec 3<"$TTY"

	# Aus einem geklonten Repo gestartet? Bei curl | sh ist $0 der Name der Shell.
	LOCAL=""
	if [ -f "$0" ]; then
		here="$(cd "$(dirname "$0")" && pwd)"
		if [ -f "$here/agent/sources.txt" ] && [ -f "$here/core/docker-compose.yml" ]; then LOCAL="$here"; fi
	fi

	if [ -z "$what" ]; then
		say "Was möchtest du auf diesem Server einrichten?" "What would you like to set up on this server?"
		say "  1) Dockposer selbst: die Oberfläche, einmal nötig. Verwaltet auch gleich diesen Server." "  1) Dockposer itself: the web interface, needed once. Also manages this server."
		say "  2) Agent: für jeden weiteren Server" "  2) Agent: for every additional server"
		choose 2 1
		if [ "$answer" = 1 ]; then what=core; else what=agent; fi
	fi
	"install_$what"
}

main "$@"
