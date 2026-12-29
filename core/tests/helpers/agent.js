// Nachgebildeter Agent: antwortet wie der echte, merkt sich alle Aufrufe und
// lässt sich vom Test umstellen (state).
import { createServer } from 'node:http';

export const TOKEN = 'a'.repeat(64);
export const OLD = 'sha256:' + '1'.repeat(64);
export const NEW = 'sha256:' + '2'.repeat(64);

const stack = (name, state, running, total, more = {}) => ({
	name, path: `/srv/stacks/${name}`, compose_hash: 'x', state,
	services_running: running, services_total: total, services_unhealthy: 0, drift: false, ...more
});
const timer = (enabled) => ({ enabled, active: enabled, next_run: '', last_run: '', last_result: '', random_delay_sec: 0 });

export async function startAgent() {
	const calls = [];
	const streams = new Set();
	const state = {
		frozen: false,
		holdUpdate: null, // Promise: so lange dauert ein Update
		stacks: [
			stack('immich', 'running', 2, 2),
			stack('paperless', 'partial', 1, 2, { drift: true }),
			stack('wiki', 'stopped', 0, 1),
			stack('umzug', 'running', 1, 1),
			stack('getrennt', 'running', 1, 1)
		],
		// Pods: mit und ohne Erlaubnis zum Aktualisieren
		pods: { nogon: '', freshrss: 'registry', ruht: 'registry' },
		stopped: ['wiki', 'ruht'],
		timer: true,
		compose: Object.fromEntries(['immich', 'paperless', 'wiki', 'umzug', 'getrennt'].map((n) => [n, `services:\n  app:\n    image: nginx:1 # ${n}\n`])),
		holdLeftovers: null, // Promise: so lange misst der Agent
		stuck: '', // lässt sich nicht löschen
		owners: { images: {}, volumes: {} },
		leftovers: { images: [], containers: [], volumes: [], folders: [], unchecked: [], owners: { images: {}, volumes: {} } },
		unmanaged: [
			{ name: 'umzug-app-1', image: 'nginx:1', project: 'umzug', working_dir: '/opt/docker/umzug', kind: 'external_stack' },
			{ name: 'getrennt-app-1', image: 'nginx:1', project: 'getrennt', working_dir: '/opt/docker/getrennt', kind: 'external_stack' },
			{ name: 'einzeln', image: 'nginx:1', kind: 'standalone' }
		]
	};
	const image = (service, more = {}) => ({ service, image: 'docker.io/library/nginx:1', digest: `nginx@${OLD}`, digests: [`nginx@${OLD}`], ...more });
	const ps = (name) => [{
		ID: 'abc123def456', Name: `${name}-app-1`, Service: 'app',
		...(state.stopped.includes(name) ? { State: 'exited', Status: 'Exited (0)' } : { State: 'running', Health: 'healthy', Status: 'Up 2 minutes (healthy)' })
	}];
	const sse = (res, lines) => {
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		res.end(lines.join(''));
	};

	const remove = (from, body) => {
		const want = JSON.parse(body);
		const failed = [];
		let removed = 0;
		for (const [kind, key] of [['images', 'id'], ['containers', 'id'], ['volumes', 'name']]) {
			for (const x of want[kind] ?? []) {
				if (x === state.stuck) failed.push({ name: x, error: 'wird noch benutzt' });
				else removed++;
			}
			from[kind] = from[kind].filter((l) => !want[kind]?.includes(l[key]) || l[key] === state.stuck);
		}
		return { removed, bytes: want.images?.length ? 4.2e9 : 0, failed };
	};

	const routes = [
		['GET /v1/health', () => ({ version: '0.9.9', docker_version: '29', disk: { stacks_path: '/srv/stacks', free_bytes: 6e11, total_bytes: 1e12 }, pods: { enabled: true, path: '/p', podman_version: '6.0.1', problem: '', scopes: [{ name: 'user', path: '/p', enabled: true, problem: '' }] } })],
		['GET /v1/stacks', () => state.stacks],
		['GET /v1/pods', () => Object.keys(state.pods).map((n) => stack(n, ...(state.stopped.includes(n) ? ['stopped', 0, 1] : ['running', 1, 1]), { scope: 'user' }))],
		['GET /v1/usage', () => ({ items: [{ name: 'immich', cpu: 3.5, mem: 812e6 }, { name: 'nogon', scope: 'user', cpu: 0.4, mem: 1.5e9 }], disk: { free: 612e9, total: 1e12 } })],
		['GET /v1/stats', () => []],
		['GET /v1/unmanaged', () => state.unmanaged],
		['GET /v1/leftovers', async () => {
			await state.holdLeftovers;
			return state.leftovers;
		}],
		['GET /v1/owners', () => state.owners],
		['POST /v1/leftovers/delete', (_, body) => remove(state.leftovers, body)],
		['POST /v1/pods-leftovers/delete', (_, body) => remove(state.leftovers.pods[0], body)],
		['GET /v1/stacks/:n/volumes', (n) => [{ name: `${n}_data`, anonymous: false, bytes: 1.8e9 }]],
		['GET /v1/pods/:n/volumes', (n) => [{ name: `systemd-${n}`, anonymous: false, bytes: null }]],
		['DELETE /v1/pods/:n', (n) => (delete state.pods[n], { deleted: true, name: n })],
		['DELETE /v1/stacks/:n', (n) => ((state.stacks = state.stacks.filter((s) => s.name !== n)), { deleted: true, name: n })],
		['GET /v1/git/status', () => ({ git_installed: true, is_repo: true, remote: '', branch: 'main', dirty_files: 0, path: '/srv/stacks' })],
		['POST /v1/git/init', () => ({ repo_created: false, gitignore_written: false, gitignore_existed: true })],
		['GET /v1/pods-autoupdate', () => timer(state.timer)],
		['POST /v1/pods-autoupdate', (_, body) => timer((state.timer = JSON.parse(body).enabled))],
		['POST /v1/stacks', () => ({ name: 'neu', hash: 'x' })],
		['GET /v1/stacks/:n/compose', (n) => ({ file: 'compose.yaml', content: state.compose[n], hash: 'x', env_files: ['.env'], pinned: n === 'paperless' })],
		['PUT /v1/stacks/:n/compose', (n, body) => ((state.compose[n] = body), { hash: 'y' })],
		['GET /v1/stacks/:n/ps', ps],
		['GET /v1/stacks/:n/images', () => [image('app')]],
		['GET /v1/stacks/:n/files', () => ({ files: [{ name: '.env', size: 3, secrets: true }], allowed: ['.env'] })],
		['GET /v1/stacks/:n/file', () => ({ exists: true, name: '.env', content: 'A=1\n' })],
		['GET /v1/stacks/:n/adopt', (n) => n === 'umzug'
			? { dirs: ['/opt/docker/umzug'], ok: true, reasons: [] }
			: { dirs: [`/opt/docker/${n}`], ok: false, reasons: ['getrennt-app-1: /data liegt in /opt/docker/getrennt/data'] }],
		['GET /v1/stacks/:n/drift', () => ({ agent_version: '0.9.9', matched_by: 'x', file_mtimes: {}, newest_file_mtime: '', oldest_container: '', files_newer: false, expected_hashes: { app: 'a' }, actual_hashes: { app: 'b' }, drift: true, drift_services: ['app'], reason: 'x' })],
		['GET /v1/pods/:n/ps', ps],
		['GET /v1/pods/:n/images', (n) => [image('app', { auto_update: state.pods[n] })]],
		['GET /v1/pods/:n/files', (n) => ({ path: `/p/${n}`, hash: 'y', files: [{ name: `${n}.container`, content: '[Container]\nImage=nginx:1\n', secret: false, unit: `${n}.service` }, { name: `${n}.env`, content: 'A=1\n', secret: true }] })]
	];
	const match = (method, path) => {
		for (const [key, fn] of routes) {
			const [m, pattern] = key.split(' ');
			const re = new RegExp('^' + pattern.replace(':n', '([^/]+)') + '$');
			const hit = m === method && re.exec(path);
			if (hit) return (body) => fn(...(hit[1] ? [decodeURIComponent(hit[1]), body] : [undefined, body]));
		}
	};

	const server = createServer(async (req, res) => {
		let body = '';
		for await (const c of req) body += c;
		const path = req.url.split('?')[0];
		if (state.frozen) return; // Verbindung steht, aber es kommt nichts
		if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
		if (path === '/v1/events') {
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.write(': heartbeat\n\n');
			const beat = setInterval(() => state.frozen || res.write(': heartbeat\n\n'), 5000);
			streams.add(res);
			res.on('close', () => (clearInterval(beat), streams.delete(res)));
			return;
		}
		calls.push({ method: req.method, path, body });
		const action = /^\/v1\/(?:stacks|pods)\/([^/]+)\/(up|down|pull|restart|update|adopt|start|stop)$/.exec(path);
		if (req.method === 'POST' && action) {
			if (action[2] === 'adopt') state.unmanaged = state.unmanaged.filter((u) => u.project !== action[1]);
			if (action[2] === 'update') {
				res.writeHead(200, { 'Content-Type': 'text/event-stream' });
				res.write('data: Stabilisierungsfenster\n\n');
				await state.holdUpdate;
				const digests = (d) => ({ app: `docker.io/library/nginx@${d}` });
				return res.end(`event: result\ndata: ${JSON.stringify({ result: 'success', old_digests: digests(OLD), new_digests: digests(NEW) })}\n\n`);
			}
			return sse(res, [`data: ${action[2]} läuft\n\n`, 'event: exit\ndata: 0\n\n']);
		}
		const fn = match(req.method, path);
		if (!fn) return res.writeHead(404).end(JSON.stringify({ error: `Testagent kennt ${req.method} ${path} nicht` }));
		res.writeHead(200, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify(await fn(body)));
	});
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	return {
		state,
		calls,
		url: `http://127.0.0.1:${server.address().port}`,
		connected: () => streams.size > 0,
		event: (action, name, project, extra = {}) => {
			for (const s of streams) s.write(`data: ${JSON.stringify({ Action: action, Actor: { Attributes: { name, 'com.docker.compose.project': project, ...extra } } })}\n\n`);
		},
		stop: () => (server.closeAllConnections(), server.close())
	};
}
