import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test, expect } from '../helpers/app.js';
import { pages, routes } from '../helpers/routes.js';

const axe = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const THEMES = ['dockposer-light', 'dockposer-dark', 'catppuccin-mocha', 'catppuccin-latte', 'nord', 'dracula', 'gruvbox-dark'];
const more = ['/stacks/1/paperless', '/stacks/1/getrennt', '/stacks/1/wiki', '/pods/1/freshrss', '/pods/1/ruht'];
/** Klappt alles auf, was Inhalte oder Formulare verbirgt. */
async function openAll(page) {
	await page.evaluate(() => document.querySelectorAll('details').forEach((d) => (d.open = true)));
	// Geöffnetes ersetzt seinen Knopf; je Seite gibt es höchstens eine Handvoll. Git-Bereiche schließen sich gegenseitig.
	const openers = page.getByRole('button', { name: /^(Stack löschen|Pod löschen|Server hinzufügen|Registry hinzufügen|Repo einrichten|Einstellungen)/ });
	if (await openers.count()) await openers.first().click();
}

test.beforeAll(async ({ ready }) => {
	const { db } = ready;
	const id = (c) => 'sha256:' + c.repeat(64);
	ready.agent.state.leftovers = {
		images: [{ id: id('a'), name: 'nginx', tagged: false, stacks: ['immich'], bytes: 3e9, created: 1_790_000_000 }],
		containers: [{ id: 'c', name: 'immich-alt-1', service: 'alt', stack: 'immich', state: 'exited' }],
		volumes: [{ name: 'immich_alt', anonymous: false, stack: 'immich', bytes: null }],
		folders: [{ stack: 'immich', name: 'alt', bytes: 5e9, partial: false }],
		unchecked: ['kaputt'], owners: { images: {}, volumes: {} }
	};
	// Von jeder Sorte etwas, damit alle Formulare erscheinen
	const now = Math.floor(Date.now() / 1000);
	for (const m of ['a', 'b']) db.prepare("insert into alerts(rule_type,server_id,severity,message,fired_at) values('crash_loop',1,'critical',?,?)").run(m, now);
	db.prepare("insert into push_subscriptions(user_id,transport,ntfy_topic,created_at) values(1,'ntfy','http://127.0.0.1:1/x',?)").run(now);
	db.prepare("insert into push_subscriptions(user_id,transport,endpoint,keys_p256dh,keys_auth,created_at) values(1,'webpush','https://push.example/x','x','x',?)").run(now);
	const Cookie = `dockposer_session=${await ready.login()}`;
	await ready.request('/settings/git?/setup', { form: { id: '1', scope: 'stacks', remote: 'https://git.example/x.git' }, headers: { Cookie } });
	db.prepare("insert into webauthn_credentials(user_id,credential_id,public_key,counter,device_name,created_at) values(1,'x','x',0,'Gerät',?)").run(now);
	db.prepare("insert into registry_credentials(host,username,secret_enc,created_at) values('ghcr.io','u','x',?)").run(now);
	db.prepare("insert into sessions(user_id,token_hash,expires_at,created_at) values(1,'x',?,?)").run(now + 9999, now);
});

for (const accept of [true, false]) {
	test(`Formulare: Rückfragen mit „${accept ? 'OK' : 'Abbrechen'}"`, async ({ page }) => {
		test.setTimeout(240_000);
		const sent = [];
		const asked = [];
		page.on('dialog', (d) => (asked.push(d.message()), accept ? d.accept() : d.dismiss()));
		await page.route('**/*', (route) => {
			if (route.request().method() !== 'POST') return route.continue();
			sent.push(route.request());
			return route.fulfill({ json: { type: 'success', status: 204 } }); // nichts wirklich ausführen
		});
		const seen = new Set();
		const wrong = [];
		for (const path of [...pages, ...more]) {
			await page.goto(path);
			await openAll(page);
			const n = await page.locator('form').count();
			for (let i = 0; i < n; i++) {
				if (i) {
					await page.goto(path);
					await openAll(page);
				}
				const form = page.locator('form').nth(i);
				const action = ((await form.getAttribute('action')) ?? '?/default').replace(/&.*/, '');
				if (['/logout', '?/totpStart'].includes(action)) continue; // normale Formulare ohne JavaScript
				seen.add(action);
				sent.length = asked.length = 0;
				await page.evaluate(() => (window.still = true));
				await form.evaluate((f) => ((f.noValidate = true), f.requestSubmit()));
				const cancelled = () => asked.length > 0 && !accept;
				await expect.poll(() => sent.length + asked.length).toBeGreaterThan(0);
				await page.waitForTimeout(60);
				const ok = cancelled() ? sent.length === 0 : sent.length === 1 && 'x-sveltekit-action' in sent[0].headers();
				if (!ok || !(await page.evaluate(() => window.still))) wrong.push(`${path} ${action}: ${sent.length} gesendet, gefragt: ${asked}`);
			}
		}
		expect(wrong).toEqual([]);
		// Aktionen, deren Formular erst nach einem anderen Schritt erscheint
		const later = ['totpConfirm', 'totpDisable'];
		const all = new Set(routes.filter((r) => pages.includes(r.path)).flatMap((r) => r.actions));
		const missing = [...all].filter((a) => !seen.has(`?/${a}`) && !later.includes(a) && a !== 'totpStart');
		expect(missing, 'Aktionen ohne geprüftes Formular').toEqual([]);
	});
}

test('Barrierefreiheit: alle Seiten in allen Farbpaletten', async ({ browser, ready }) => {
	test.setTimeout(240_000);
	// Ohne CSP, weil axe von außen eingefügt wird
	const context = await browser.newContext({ baseURL: ready.url, bypassCSP: true, locale: 'de-DE', serviceWorkers: 'block', viewport: { width: 1400, height: 900 }, extraHTTPHeaders: { 'X-Forwarded-For': '10.9.9.9' } });
	const page = await context.newPage();
	const violations = new Set();
	const check = async (path) => {
		await page.goto(path);
		await openAll(page);
		await page.waitForLoadState('networkidle'); // Reste kommen nach
		await openAll(page);
		await page.evaluate(axe);
		for (const theme of THEMES) {
			const found = await page.evaluate(async (t) => {
				document.documentElement.dataset.theme = t;
				await new Promise((r) => setTimeout(r, 60));
				return (await axe.run({ runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] })).violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.html.slice(0, 120)}`));
			}, theme);
			for (const f of found) violations.add(`${path} [${theme}] ${f}`);
		}
	};
	await check('/login');
	await context.addCookies([{ name: 'dockposer_session', value: await ready.login(), url: ready.url }]);
	for (const path of [...pages, ...more]) await check(path);
	await context.close();
	expect([...violations]).toEqual([]);
});

test('Auf dem Handy ragt nichts über den Rand', async ({ page }) => {
	await page.setViewportSize({ width: 375, height: 800 });
	const wide = [];
	for (const path of [...pages, ...more]) {
		await page.goto(path);
		await openAll(page);
		const width = await page.evaluate(() => document.documentElement.scrollWidth);
		if (width > 375) wide.push(`${path}: ${width}px`);
	}
	expect(wide).toEqual([]);
});

test('Nichts wird von fremden Servern geladen', async ({ page, ready }) => {
	const foreign = [];
	page.on('request', (r) => r.url().startsWith(ready.url) || r.url().startsWith('data:') || foreign.push(r.url()));
	for (const path of ['/', '/settings', '/stacks/1/immich']) await page.goto(path, { waitUntil: 'networkidle' });
	expect(foreign).toEqual([]);
});
