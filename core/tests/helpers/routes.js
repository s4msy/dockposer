// Liest Seiten, Endpunkte und Formular-Aktionen aus dem Quelltext. Neue Routen
// sind damit automatisch Teil der Tests — vergessen kann man sie nicht.
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

const root = join(import.meta.dirname, '..', '..', 'src', 'routes');
const params = { server: '1', serverId: '1', name: 'immich', stack: 'immich', action: 'restart', containerId: 'abc123def456' };

export const routes = readdirSync(root, { recursive: true })
	.filter((f) => /\+(server|page\.server)\.ts$/.test(f))
	.map((file) => {
		const src = readFileSync(join(root, file), 'utf8');
		const dir = dirname(file).replaceAll('\\', '/');
		const isPod = dir.startsWith('pods/');
		const path = ('/' + (dir === '.' ? '' : dir)).replace(/\[(\w+)\]/g, (_, p) => {
			if (!params[p]) throw new Error(`Testwert für [${p}] fehlt (tests/helpers/routes.js)`);
			return isPod && p === 'name' ? 'nogon' : params[p];
		});
		const endpoint = file.endsWith('+server.ts');
		const block = src.slice(src.search(/export const actions/));
		return {
			file, path, endpoint,
			methods: endpoint ? [...src.matchAll(/export const (GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1]) : [],
			actions: !endpoint && /export const actions/.test(src) ? [...block.matchAll(/^\t(\w+): async/gm)].map((m) => m[1]) : []
		};
	});

export const pages = routes.filter((r) => !r.endpoint && !['/login', '/setup', '/logout'].includes(r.path)).map((r) => r.path);
