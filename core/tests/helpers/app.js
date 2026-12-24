// Startet je Testdatei einen eigenen Core mit frischer Datenbank, dazu Agent
// und ntfy als Nachbildung. Nichts davon berührt echte Server.
import { test as base, expect } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { startAgent, TOKEN } from './agent.js';

export const USER = 'admin';
export const PASSWORD = 'ein-langes-testpasswort';
const root = join(import.meta.dirname, '..', '..');

async function freePort() {
	const s = createServer();
	await new Promise((r) => s.listen(0, '127.0.0.1', r));
	const { port } = s.address();
	await new Promise((r) => s.close(r));
	return port;
}

async function startNtfy() {
	const received = [];
	const ntfy = { status: 200, body: '{"id":"1"}', received };
	const server = createServer(async (req, res) => {
		let body = '';
		for await (const c of req) body += c;
		received.push(JSON.parse(body));
		res.writeHead(ntfy.status).end(ntfy.body);
	});
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	return Object.assign(ntfy, { url: `http://127.0.0.1:${server.address().port}/test`, stop: () => server.close() });
}

let client = 0;
/** Jede Adresse hat ihre eigene Anmelde-Sperre — sonst bremsen sich Tests gegenseitig. */
export const nextIp = () => `10.0.${Math.floor(++client / 250)}.${(client % 250) + 1}`;

export const test = base.extend({
	/** Zusätzliche Umgebungsvariablen für den Core */
	coreEnv: [{}, { scope: 'worker', option: true }],

	core: [
		async ({ coreEnv }, use) => {
			const dir = mkdtempSync(join(tmpdir(), 'dockposer-test-'));
			const port = await freePort();
			const url = `http://localhost:${port}`;
			const env = {
				...process.env, NODE_ENV: 'production', PORT: String(port), ORIGIN: url,
				DATABASE_PATH: join(dir, 'test.db'), SESSION_SECRET: 'c'.repeat(64), ENCRYPTION_KEY: 'b'.repeat(64),
				ADDRESS_HEADER: 'X-Forwarded-For', TZ: 'Europe/Berlin', ...coreEnv
			};
			execFileSync(process.execPath, ['migrate.js'], { cwd: root, env });
			const proc = spawn(process.execPath, ['--import', './tests/helpers/registry.js', 'build'], { cwd: root, env });
			let log = '';
			proc.stdout.on('data', (d) => (log += d));
			proc.stderr.on('data', (d) => (log += d));
			await expect.poll(() => (proc.exitCode === null ? log : `beendet: ${log}`), { timeout: 15_000 }).toContain('Listening');

			const [agent, ntfy] = await Promise.all([startAgent(), startNtfy()]);
			const db = new Database(env.DATABASE_PATH);
			/** Anfrage ohne Browser; Formulardaten als Objekt */
			const request = (path, { form, headers, ...init } = {}) =>
				fetch(url + path, {
					redirect: 'manual',
					...(form ? { method: 'POST', body: new URLSearchParams(form) } : {}),
					...init,
					headers: { Origin: url, 'X-Forwarded-For': nextIp(), ...headers }
				});
			const cookieOf = (res) => /dockposer_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
			const core = {
				url, db, agent, ntfy, request, cookieOf,
				log: () => log,
				login: async (extra = {}) => cookieOf(await request('/login', { form: { username: USER, password: PASSWORD, ...extra }, headers: { Accept: 'text/html' } }))
			};
			await use(core);
			proc.kill();
			agent.stop();
			ntfy.stop();
			db.close();
		},
		{ scope: 'worker' }
	],

	/** Core mit Konto, einem Server und geladenen Stacks */
	ready: [
		async ({ core }, use) => {
			const html = { Accept: 'text/html' };
			await core.request('/setup', { form: { username: USER, password: PASSWORD }, headers: html });
			const Cookie = `dockposer_session=${await core.login()}`;
			await core.request('/settings/servers?/add', { form: { name: 'testserver', baseUrl: core.agent.url, token: TOKEN }, headers: { ...html, Cookie } });
			await core.request('/', { headers: { Cookie } }); // gleicht die Stacks ab
			await use(core);
		},
		{ scope: 'worker' }
	],

	/** Angemeldete Seite. Skriptfehler und blockierte Inhalte lassen den Test scheitern. */
	page: async ({ browser, ready }, use) => {
		const context = await browser.newContext({
			baseURL: ready.url, locale: 'de-DE', viewport: { width: 1400, height: 900 }, serviceWorkers: 'block',
			extraHTTPHeaders: { 'X-Forwarded-For': nextIp() }
		});
		await context.addCookies([{ name: 'dockposer_session', value: await ready.login(), url: ready.url }]);
		const page = await context.newPage();
		const problems = [];
		page.on('pageerror', (e) => problems.push(e.message));
		page.on('console', (m) => /Content.Security.Policy/i.test(m.text()) && problems.push(m.text()));
		await use(page);
		await context.close();
		expect(problems).toEqual([]);
	}
});
export { expect };
