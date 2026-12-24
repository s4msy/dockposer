// install.sh mit vorbereiteten Antworten. Docker, id und curl sind Attrappen;
// geschrieben wird nur in einen temporären Ordner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

const repo = join(import.meta.dirname, '..', '..', '..');
const me = userInfo().username;
const TOKEN = 'ab'.repeat(32);

function setup({ stubs = {}, env = {} } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'dockposer-install-'));
	for (const d of ['bin', 'repo/core', 'repo/agent', 'stacks/immich', 'stacks/wiki', 'stacks/leer']) mkdirSync(join(dir, d), { recursive: true });
	copyFileSync(join(repo, 'install.sh'), join(dir, 'repo/install.sh'));
	writeFileSync(join(dir, 'repo/core/docker-compose.yml'), '');
	writeFileSync(join(dir, 'repo/agent/sources.txt'), '');
	writeFileSync(join(dir, 'repo/agent/install.sh'), `echo "TOKEN=$DOCKPOSER_TOKEN" "$@" > ${dir}/agent-args`);
	writeFileSync(join(dir, 'stacks/immich/compose.yaml'), '');
	writeFileSync(join(dir, 'stacks/wiki/docker-compose.yml'), '');
	const all = {
		id: `if [ "$*" = -u ]; then echo 0; else exec /usr/bin/id "$@"; fi`,
		docker: `echo "$*" >> ${dir}/docker-calls; case "$1" in inspect) exit 1 ;; ps) case "$*" in *working_dir*) echo ${dir}/stacks/immich; echo ${dir}/stacks/wiki; echo /weg/x ;; esac ;; esac`,
		curl: 'exit 0', ss: 'exit 0', podman: 'exit 1', 'firewall-cmd': 'exit 1', ufw: 'exit 1', chown: 'exit 0',
		ip: `printf '%s\\n' '2: eth0    inet 203.0.113.7/24 x' '3: wg0    inet 10.99.0.5/24 x' '4: docker0    inet 172.17.0.1/16 x'`,
		...stubs
	};
	for (const [name, body] of Object.entries(all)) {
		writeFileSync(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`);
		chmodSync(join(dir, 'bin', name), 0o755);
	}
	const run = (args, answers) => {
		writeFileSync(join(dir, 'tty'), answers.map((a) => a + '\n').join(''));
		const r = spawnSync('sh', [join(dir, 'repo/install.sh'), ...args], {
			encoding: 'utf8', timeout: 20_000,
			env: { PATH: `${dir}/bin:${process.env.PATH}`, DOCKPOSER_LANG: 'de', DOCKPOSER_TTY: join(dir, 'tty'), DOCKPOSER_AGENT_ENV: join(dir, 'agent.env'), SUDO_USER: me, ...env }
		});
		return { code: r.status, out: r.stdout + r.stderr };
	};
	const read = (f) => readFileSync(join(dir, f), 'utf8');
	return { dir, run, read };
}
const parse = (s) => Object.fromEntries(s.split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

test('Core: Vorgaben genügen, Geheimnisse sind neu und nur für den Besitzer lesbar', () => {
	const t = setup();
	const r = t.run([], ['', '', '']); // Core, erkannter Ordner, localhost
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /Gefundene Stacks: 2/);
	const env = parse(t.read('repo/core/.env'));
	assert.equal(env.STACKS_PATH, `${t.dir}/stacks`);
	assert.equal(env.ORIGIN, 'http://localhost:3000');
	const keys = [env.SESSION_SECRET, env.ENCRYPTION_KEY, env.LOCAL_AGENT_TOKEN];
	for (const k of keys) assert.match(k, /^[0-9a-f]{64}$/);
	assert.equal(new Set(keys).size, 3);
	assert.equal(statSync(join(t.dir, 'repo/core/.env')).mode & 0o777, 0o600);
	assert.match(t.read('docker-calls'), /compose build --pull\ncompose up -d/);
});

test('Core: falsche Eingaben werden erklärt statt übernommen', () => {
	const t = setup({ stubs: { ss: 'case "$*" in *:3000) echo belegt ;; esac' } });
	const neu = join(t.dir, 'neu');
	const r = t.run(['core'], ['stacks', `${t.dir}/a b`, `${t.dir}/stacks/immich`, neu, 'n', neu, 'j', 'http://x.example.com', 'x.example.com/pfad', 'x.example.com/']);
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /selbst ein Stack/);
	assert.ok(existsSync(neu));
	const env = parse(t.read('repo/core/.env'));
	assert.equal(env.STACKS_PATH, neu);
	assert.equal(env.ORIGIN, 'https://x.example.com');
	assert.equal(env.CORE_LISTEN, '127.0.0.1:3001');
	assert.match(r.out, /reverse_proxy 127\.0\.0\.1:3001/);
});

test('Core: erneutes Ausführen aktualisiert und lässt die Einstellungen in Ruhe', () => {
	const t = setup();
	const old = 'ORIGIN=https://alt.example.com\nENCRYPTION_KEY=wichtig\n';
	writeFileSync(join(t.dir, 'repo/core/.env'), old);
	const r = t.run(['core'], []);
	assert.equal(r.code, 0, r.out);
	assert.equal(t.read('repo/core/.env'), old);
	assert.match(t.read('docker-calls'), /compose up -d/);
});

test('Core: läuft er schon woanders, wird nichts angefasst', () => {
	const t = setup({ stubs: { docker: 'case "$1" in inspect) echo /home/x/dockposer/core ;; esac' } });
	const r = t.run(['core'], []);
	assert.equal(r.code, 1);
	assert.match(r.out, /läuft hier schon aus \/home\/x\/dockposer\/core/);
	assert.ok(!existsSync(join(t.dir, 'repo/core/.env')));
});

test('Agent: VPN-Adresse ist die Vorgabe, Token wird erzeugt', () => {
	const t = setup();
	const r = t.run([], ['2', '1', '', '', '', '', '.env, Caddyfile', '']);
	assert.equal(r.code, 0, r.out);
	const m = /^TOKEN=([0-9a-f]{64}) (.*)$/.exec(t.read('agent-args').trim());
	assert.equal(m[2], `--src ${t.dir}/repo/agent --user ${me} --stacks ${t.dir}/stacks --listen 10.99.0.5:8720 --editable-files .env,Caddyfile`);
	assert.ok(r.out.includes(m[1]), 'erzeugtes Token wird angezeigt');
	assert.ok(!r.out.includes('172.17.0.1'));
	assert.match(r.out, /http:\/\/10\.99\.0\.5:8720/);
});

test('Agent: öffentliche Adresse nur nach Rückfrage, Token aus der Oberfläche', () => {
	const t = setup();
	const r = t.run(['agent', '--token', TOKEN], ['', '', '1', 'n', '1', 'j', '99999', '9000', '']);
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /unverschlüsselt/);
	assert.match(t.read('agent-args'), new RegExp(`^TOKEN=${TOKEN} .*--listen 203\\.0\\.113\\.7:9000 `));
	assert.ok(!r.out.includes(TOKEN));
});

test('Agent: ohne „ip" funktioniert die Adressauswahl genauso', () => {
	const t = setup({ stubs: { ip: 'exit 1', hostname: 'echo "192.168.1.24 172.17.0.1 fe80::1 "' } });
	const r = t.run(['agent', '--token', TOKEN], ['', '', '1', '', '']);
	assert.equal(r.code, 0, r.out);
	assert.match(t.read('agent-args'), /--listen 192\.168\.1\.24:8720/);
});

test('Agent: Pods, und die Firewall öffnet nur für den Core', () => {
	const t = setup({
		// id -u BENUTZER: Pods verlangen einen normalen Benutzer
		stubs: { id: 'if [ "$*" = -u ]; then echo 0; elif [ "$1" = -un ]; then echo "$2"; else echo 1000; fi', podman: 'echo 6.0.1', loginctl: 'exit 0' }
	});
	writeFileSync(join(t.dir, 'bin/ufw'), `#!/bin/sh\necho "$*" >> ${t.dir}/ufw\n[ "$1" = status ] && echo "Status: active"\nexit 0\n`);
	const r = t.run(['agent', '--token', TOKEN], ['2', '', 'n', '', '', '', '10.99.0.1']);
	assert.equal(r.code, 0, r.out);
	assert.match(t.read('agent-args'), /--pods --no-docker --listen 10\.99\.0\.5:8720/);
	assert.match(t.read('ufw'), /allow from 10\.99\.0\.1 to any port 8720 proto tcp/);
});

test('Agent: vorhandene Einrichtung nur aktualisieren', () => {
	const t = setup();
	writeFileSync(join(t.dir, 'agent.env'), `DOCKPOSER_TOKEN=${TOKEN}\n`);
	assert.equal(t.run(['agent'], ['1']).code, 0);
	assert.equal(t.read('agent-args').trim(), `TOKEN= --src ${t.dir}/repo/agent`);
	// Einstellungen ändern: Bisheriges steht als Vorgabe da
	writeFileSync(join(t.dir, 'agent.env'), `DOCKPOSER_TOKEN=${TOKEN}\nDOCKPOSER_LISTEN=203.0.113.7:9001\nDOCKPOSER_EDITABLE_FILES=*.conf\nDOCKPOSER_STACKS=${t.dir}/stacks/leer\n`);
	const r = t.run(['agent'], ['2', '', '', '', 'j', '', '', '']);
	assert.equal(r.code, 0, r.out);
	assert.match(t.read('agent-args'), new RegExp(`^TOKEN=${TOKEN} .*--stacks \\S+/leer --listen 203\\.0\\.113\\.7:9001 --editable-files \\*\\.conf`));
});

test('Ohne Terminal oder ohne root bricht das Skript verständlich ab', () => {
	const t = setup({ env: { DOCKPOSER_LANG: 'en' } });
	assert.match(t.run(['core'], []).out, /Input aborted/);
	const user = setup({ stubs: { id: 'echo 1000' } });
	assert.match(user.run(['core'], []).out, /mit sudo/);
});
