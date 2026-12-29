# Dockposer

**Lean Docker Compose management for multiple servers. Mobile-first PWA. The filesystem is the source of truth.**

Dockposer manages Compose stacks that live as ordinary files in `~/stacks` (or any path you configure) on each of your servers. It adopts existing setups as they are, never takes ownership of your files, and stays usable alongside the CLI. Running `docker compose up` over SSH breaks nothing — Dockposer notices the change and shows it.

> Status: used in production on the author's homelab. Interfaces are stable; expect occasional rough edges.

---

## Why another one?

Tested and set aside: **Portainer** (heavy, moves compose files into its own database), **Dockge** (Node.js overhead per instance, single-host thinking), **Dockhand** (weak mobile overview), **Arcane** (destroyed deployments during stack adoption), **Komodo** (powerful but overwhelming), **Dokploy/Coolify** (PaaS philosophy, Traefik lock-in).

Dockposer fills the gap: **Compose only, multi-server through tiny agents, genuinely usable on a phone, and an alerting system that pushes straight to your device.**

### What it does

- **Manage stacks** — start, stop, restart, edit `compose.yaml` with validation before writing, create and delete stacks
- **Alerting with Web Push** — crash loops, unexpected exits, OOM kills, failing health checks, agents going offline, Docker daemon restarts and outages, low disk space. Delivered to your phone via Web Push (no third-party service required) or ntfy
- **Updates with automatic rollback** — checks registries for new image digests, updates on request or on a schedule, watches a stabilisation window and rolls back to the previous digests if containers fail to come up healthy
- **Clean-up per stack and pod** — each one shows what it left behind (old images, orphaned containers, unused volumes) with its size, instead of one long list of unnamed leftovers. Dockposer remembers which image and unnamed volume belonged where, because Docker forgets it after an update. Volumes are only ever deleted one by one
- **Desktop table** — on wide screens each stack shows containers, CPU, RAM, pending versions and its last update in one row; on phones it stays a compact list
- **Readable** — all colour themes meet WCAG AA contrast (4.5:1 for text, 3:1 for controls), checked with `npm run check:contrast`; states differ in shape as well as colour
- **Guard against duplicate stacks** — if containers of a stack run from a different folder, updates, `up` and `down` are blocked instead of silently switching them to other data. If data, images and configuration are identical, one button moves them here; anything else is left to you
- **Live status** — per-stack state, per-service health and resource usage, streamed logs and command output
- **Config editing** — `.env` and other allow-listed files (e.g. `Caddyfile`) directly in the UI
- **Optional Git backend** — every change committed to a repo in the stacks folder, with a sensible `.gitignore` that keeps volumes and secrets out
- **Visibility** — shows containers running outside the stacks folder so nothing hides from you
- **Podman pods** — rootless and rootful Quadlet applications (`.pod`/`.container` files) appear next to Compose stacks: status, start/stop/restart, logs and the same alerts. Create, edit and delete them in the browser; every save is checked with Podman's own Quadlet generator first, and an optional second Git repo in the Quadlet path records each change. Updates work like for stacks — same feed, notifications, policy and history — and run through `podman auto-update` with a stabilization window and rollback. Requires Podman 6.0

### What it deliberately does not do

No web terminal (it links to your native SSH client via `ssh://` instead), no registry browser, no volume explorer, no network management, no Kubernetes, no Swarm, no building images from Git, no multi-tenant RBAC.

Feature bloat is the documented cause of death for half the competition. Anything not on the list above needs a very good reason.

---

## Screenshots

All screenshots are from a phone — that is the primary target. On a wide screen the overview becomes a table.

<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <a href="docs/screenshots/stack-updates.png"><img src="docs/screenshots/stack-updates.png" alt="Stack detail: update check per service, update history with automatic and manual runs, live service health with CPU and memory" width="260"></a>
      <br><sub><b>Stack detail</b><br>Update check, history, live health</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="docs/screenshots/compose-editor.png"><img src="docs/screenshots/compose-editor.png" alt="Compose editor with syntax highlighting, Git tracking toggle and a save button that validates before writing" width="260"></a>
      <br><sub><b>Compose editor</b><br>Validated before writing, optional Git tracking</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="docs/screenshots/alert-rules.png"><img src="docs/screenshots/alert-rules.png" alt="Alert rules: crash loop, unexpected exit, unhealthy, out of memory, failed update, failed pull, successful update, low disk space, agent unreachable — each switchable" width="260"></a>
      <br><sub><b>Alert rules</b><br>Pick what reaches your phone</sub>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top">
      <a href="docs/screenshots/settings-push.png"><img src="docs/screenshots/settings-push.png" alt="Settings: passkeys, Web Push per device with ntfy fallback, links to server, Git backend and registry settings" width="260"></a>
      <br><sub><b>Passkeys &amp; push</b><br>Fingerprint login, Web Push per device</sub>
    </td>
    <td align="center" valign="top">
      <a href="docs/screenshots/settings-themes.png"><img src="docs/screenshots/settings-themes.png" alt="Settings: TOTP two-factor authentication, language selection and eight colour themes including Catppuccin, Nord, Dracula and Gruvbox" width="260"></a>
      <br><sub><b>Two-factor, language, themes</b><br>German &amp; English, eight themes</sub>
    </td>
    <td></td>
  </tr>
</table>

---

## Requirements

**Core** (one machine, must be always on): Docker with the Compose plugin, a reverse proxy terminating TLS. HTTPS is mandatory — service workers and Web Push do not work without it.

**Agent** (each managed server): Linux (x86-64 or ARM64), Docker with the Compose plugin, a user in the `docker` group. `git` only if you want the Git backend.

**Pods** (optional, per server): Podman 6.0 or newer, rootless, systemd with lingering enabled for the agent user (the installer does this). Pods live where Podman expects them — one folder per pod under `~/.config/containers/systemd/` — so `podman quadlet list`, `systemctl --user` and editing over SSH see exactly what Dockposer sees. Debian 13 and Ubuntu 24.04/26.04 ship older Podman versions; Fedora ships 6.0.

Docker's `live-restore` is not required. Without it, a daemon restart (e.g. a package update) stops every container; Dockposer recognises this and sends a single notice instead of one alert per container, then reports any container that did not come back on its own.

---

## Quick start

Run this on the server that should host Dockposer:

```sh
curl -fsSL https://raw.githubusercontent.com/s4msy/dockposer/main/install.sh | sudo sh
```

The script asks what to set up:

- **Dockposer itself** (once): where your compose files live and the address you will open it at. It generates all secrets, builds the containers and starts them.
- **Agent** (every additional server): Docker stacks, Podman pods or both, the user, IP address, port, editable files and token. If a firewall is active, it offers to open the port for the core only.

Prefer to read it first? `curl -fsSLO https://raw.githubusercontent.com/s4msy/dockposer/main/install.sh`, then `sudo sh install.sh`.

After setting up Dockposer itself:

1. Point your reverse proxy at `127.0.0.1:3000`, for example with Caddy:

   ```
   dockposer.example.com {
       reverse_proxy 127.0.0.1:3000
   }
   ```

   If the proxy runs in a container or on another machine, change `CORE_LISTEN` in `/opt/dockposer/core/.env`.
2. Open the address and create the admin account right away. The server Dockposer runs on is registered automatically.
3. Set up TOTP or a passkey before adding more servers.

**Update:** run the same command again. Settings and data stay as they are.

**Uninstall:** `cd /opt/dockposer/core && docker compose down`, then delete `/opt/dockposer`. For an agent: `systemctl disable --now dockposer-agent`, then delete `/usr/local/bin/dockposer-agent`, `/etc/dockposer-agent.env` and `/etc/systemd/system/dockposer-agent.service`. Your stacks are not touched.

<details>
<summary>Manual setup and automation</summary>

**Core**

```sh
git clone https://github.com/s4msy/dockposer && cd dockposer/core
cp .env.example .env   # fill in the values, every setting is explained there
docker compose up -d --build
```

**Agent** — register the server in the UI first (**Settings → Servers**, leave the token empty to have one generated), then:

```sh
curl -fsSL https://raw.githubusercontent.com/s4msy/dockposer/main/agent/install.sh | sudo sh -s -- \
  --token <TOKEN> \
  --user <docker-user> \
  --stacks /home/user/stacks \
  --listen <interface-ip>:8720
```

- `--listen` must be an address the core can reach (VPN or LAN). The default `127.0.0.1` is only reachable from the same machine.
- `--pods` adds Podman pods (default path `~/.config/containers/systemd`, override with `--pods-path`), `--pods-rootful` adds those in `/etc/containers/systemd` (the agent then runs as root), `--no-docker` is for hosts without Docker.
- `--base <raw-url>` installs from a fork, `--src <folder>` from a local checkout.

The agent is built on the server: with Go if it is installed, otherwise in a temporary container. See [`agent/README.md`](agent/README.md) for details, firewall rules and troubleshooting.

</details>

---

## Architecture

```
                 ┌──────────────────────────────┐
                 │   Dockposer Core (SvelteKit) │
                 │  UI · API · alert pipeline   │
                 │  SQLite · Web Push           │
                 └──────┬───────────┬───────────┘
        HTTPS (proxy)   │           │  outbound: registry HEAD requests
                        │           │  (update detection)
         ┌──────────────┼───────────┼──────────────┐
         │ token auth   │           │              │
   ┌─────▼─────┐  ┌─────▼─────┐  ┌──▼────────┐
   │  Agent 1  │  │  Agent 2  │  │  Agent 3  │     per server:
   │ (Go, tiny)│  │           │  │           │     - Docker socket (local)
   │           │  │           │  │           │     - read/write ~/stacks
   └───────────┘  └───────────┘  └───────────┘     - run docker compose
```

**All connections go from core to agent.** Agents need a reachable port but no callback setup. They are deliberately dumb: they run compose commands, stream events and stats, and report filesystem state. Crash-loop counting, alert decisions and digest comparisons all happen in the core.

Agents hold no state beyond their config file. If an agent dies, everything keeps running — it is a pass-through to the Docker socket and the filesystem, nothing more.

**Stack:** SvelteKit (Node adapter, Svelte 5 runes) · SQLite via Drizzle ORM · `jose` for sessions, TOTP, WebAuthn · `web-push` for notifications · Go standard library for the agent.

---

## Security

- Second factor: TOTP or WebAuthn/passkeys — optional, but strongly recommended before you register servers. A passkey replaces password and TOTP — device possession plus biometrics are already two factors
- Sessions are signed cookies backed by a database table. The settings list all signed-in devices and sign them out individually or all at once; changing the password signs out all other devices
- Adding or removing passkeys, disabling TOTP and changing the password all require the current password
- The core runs as an unprivileged user (uid 1000) and loads nothing from third-party servers — fonts are bundled
- Agent tokens, TOTP secrets, registry credentials and Git remotes are encrypted at rest (AES-256-GCM) with `ENCRYPTION_KEY`
- Rate limiting on login and TOTP endpoints. Behind a reverse proxy, set `ADDRESS_HEADER` (see `.env.example`) so the limit counts per client instead of for everyone together
- `/setup` is open until the first account exists — create it right after the first start, before the address is public
- Each TOTP code works for one login only
- Registry credentials are only sent over HTTPS and only to the registry's own domain
- With `--pods-rootful` the agent runs as root. Files in the rootless Quadlet folder are still accessed with that user's own file permissions
- The core talks to agents over plain HTTP unless you give it an `https://` URL — use a VPN (WireGuard) or TLS between machines, otherwise the token travels unencrypted
- The agent only exposes files you allow-list, only directly inside stack folders, and rejects path traversal
- Agents should bind to a VPN or LAN interface and be firewalled to the core's address. They are not designed to face the public internet unauthenticated
- Dockposer never manages credentials on your servers: `docker login` for private registries and SSH deploy keys for Git pushes stay yours

---

## Documentation

- [`agent/README.md`](agent/README.md) — agent installation, `--listen`, firewall, editable config files, Git backend, private registries, troubleshooting

---

## Contributing

Bug reports and focused pull requests are welcome. Before proposing a feature, please check the "deliberately does not do" list above — the scope limit is the point, not an oversight.

`./test.sh` runs everything that has to pass before a change ships: Go vet and tests, type and accessibility checks, unit tests, and end-to-end tests against a mocked agent in a real browser. It needs Go, Node 26 and Chromium (`cd core && npm ci && npx playwright install chromium`, or point `CHROME_PATH` at an installed one). `DOCKPOSER_TEST_DOCKER=1 ./test.sh` additionally tests the agent against your local Docker, using only containers named `dockposer-test-*`.

---

## License

[GNU Affero General Public License v3.0](LICENSE).

If you run a modified version as a network service, the AGPL requires you to offer its source to users of that service.
