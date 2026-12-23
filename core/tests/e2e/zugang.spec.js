import { test, expect, USER, PASSWORD, nextIp } from '../helpers/app.js';
import { routes } from '../helpers/routes.js';
import * as OTPAuth from 'otpauth';

const html = { Accept: 'text/html' };
// Bewusst ohne Anmeldung erreichbar
const PUBLIC = new Set(['/login', '/setup', '/logout', '/api/webauthn/auth']);

test.describe.configure({ mode: 'serial' });

test('Einrichtung legt auch bei gleichzeitigen Anfragen nur ein Konto an', async ({ core }) => {
	await Promise.all([1, 2, 3, 4].map((i) => core.request('/setup', { form: { username: `${USER}${i}`, password: PASSWORD }, headers: html })));
	const users = core.db.prepare('select username from users').all();
	expect(users).toHaveLength(1);
	core.db.prepare('update users set username = ?').run(USER);
	const again = await core.request('/setup', { headers: html });
	expect(again.headers.get('location')).toBe('/login');
});

test('Ohne Anmeldung ist keine Route erreichbar', async ({ ready }) => {
	const guarded = routes.filter((r) => !PUBLIC.has(r.path));
	expect(guarded.length).toBeGreaterThan(14);
	const open = [];
	ready.agent.calls.length = 0;
	for (const r of guarded) {
		for (const method of r.methods) {
			const res = await ready.request(r.path, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
			if (res.status !== 401) open.push(`${method} ${r.path} → ${res.status}`);
		}
		if (r.endpoint) continue;
		const res = await ready.request(r.path, { headers: html });
		if (res.headers.get('location') !== '/login') open.push(`${r.path} → ${res.status}`);
		for (const action of r.actions) {
			const res = await ready.request(action === 'default' ? r.path : `${r.path}?/${action}`, { form: { id: '1' }, headers: html });
			if (res.headers.get('location') !== '/login') open.push(`${r.path}?/${action} → ${res.status}`);
		}
	}
	expect(open).toEqual([]);
	expect(ready.agent.calls).toEqual([]);
});

test('Fremde Seiten können keine Aktion auslösen', async ({ ready }) => {
	const Cookie = `dockposer_session=${await ready.login()}`;
	for (const form of [undefined, { x: '1' }]) {
		const res = await ready.request('/api/agent/1/immich/action/down', { method: 'POST', form, headers: { Cookie, Origin: 'http://evil.localhost' } });
		expect(res.status).toBe(403);
	}
	expect(ready.agent.calls.filter((c) => c.path.endsWith('/down'))).toEqual([]);
});

test('Sicherheits-Header sind gesetzt', async ({ ready }) => {
	const h = (await ready.request('/login')).headers;
	expect(h.get('x-frame-options')).toBe('DENY');
	expect(h.get('x-content-type-options')).toBe('nosniff');
	expect(h.get('content-security-policy')).toMatch(/default-src 'self'.*script-src 'self' 'nonce-/);
});

test('Zugangsdaten stehen in keiner Seite', async ({ ready }) => {
	const Cookie = `dockposer_session=${await ready.login()}`;
	const secrets = Object.values(ready.db.prepare('select agent_token_enc from servers').get());
	for (const path of ['/', '/settings/servers', '/settings/git', '/stacks/1/immich']) {
		const body = await (await ready.request(path, { headers: { Cookie } })).text();
		for (const s of [...secrets, 'a'.repeat(64), 'agentTokenEnc']) expect(body, path).not.toContain(s);
	}
});

test('Anmeldung: falsches Passwort, Sperre je Adresse', async ({ ready }) => {
	const headers = { ...html, 'X-Forwarded-For': nextIp() };
	const attempt = (password) => ready.request('/login', { form: { username: USER, password }, headers });
	for (let i = 0; i < 10; i++) expect((await attempt('falsch')).status).toBe(400);
	expect((await attempt(PASSWORD)).status).toBe(429);
	expect(await ready.login()).toBeTruthy(); // andere Adresse bleibt frei
});

test('Zweiter Faktor: Code gilt einmal, Abschalten nur mit Passwort', async ({ ready }) => {
	const Cookie = `dockposer_session=${await ready.login()}`;
	const post = (action, form = {}) => ready.request(`/settings?/${action}`, { form, headers: { Cookie } });
	const enabled = () => ready.db.prepare('select totp_enabled e from users').get().e === 1;

	const started = await (await post('totpStart')).text();
	const secret = /secret=([A-Z2-7]+)/.exec(started)[1];
	const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) });
	await post('totpConfirm', { code: totp.generate(), totp: totp.generate() });
	expect(enabled()).toBe(true);

	expect(await ready.login()).toBeUndefined();
	const code = totp.generate();
	expect(await ready.login({ totp: code })).toBeTruthy();
	expect(await ready.login({ totp: code })).toBeUndefined();

	await post('totpStart');
	expect(enabled()).toBe(true);
	await post('totpDisable', { password: 'falsch' });
	expect(enabled()).toBe(true);
	await post('totpDisable', { password: PASSWORD });
	expect(enabled()).toBe(false);
});

test('Passkey: anlegen und entfernen nur mit Passwort, Anmeldung damit', async ({ page, ready }) => {
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('WebAuthn.enable');
	await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true } });
	page.on('dialog', (d) => d.accept('Testgerät'));
	const count = () => ready.db.prepare('select count(*) n from webauthn_credentials').get().n;

	await page.goto('/settings');
	const add = page.getByRole('button', { name: 'Passkey hinzufügen' });
	const password = page.locator('#pw-passkey');
	await expect(add).toBeDisabled();
	await password.fill('falsch');
	await add.click();
	await expect(page.getByRole('alert')).toBeVisible();
	expect(count()).toBe(0);
	await password.fill(PASSWORD);
	await add.click();
	await expect(page.getByText('Testgerät')).toBeVisible();

	await page.context().clearCookies();
	await page.goto('/login');
	await page.getByRole('button', { name: /Passkey|Fingerabdruck/ }).click();
	await page.waitForURL(ready.url + '/');

	await page.goto('/settings');
	const remove = page.locator('form[action="?/removePasskey"] button');
	await password.fill('falsch');
	await remove.click();
	await expect(page.getByRole('alert')).toBeVisible();
	expect(count()).toBe(1);
	await password.fill(PASSWORD);
	await remove.click();
	await expect(page.getByText('Testgerät')).toHaveCount(0);
});

test('Neues Passwort meldet alle anderen Geräte ab', async ({ page, ready }) => {
	const other = `dockposer_session=${await ready.login()}`;
	await page.goto('/settings');
	await page.locator('summary', { hasText: 'Passwort ändern' }).click();
	await page.locator('#pw-current').fill(PASSWORD);
	await page.locator('#pw-new').fill(PASSWORD + '2');
	await page.locator('form[action="?/changePassword"] button').click();
	await expect(page.getByRole('status')).toContainText('Passwort geändert');
	expect((await ready.request('/', { headers: { ...html, Cookie: other } })).headers.get('location')).toBe('/login');
	await page.reload();
	await expect(page).toHaveURL(/settings/);
	expect(await ready.login()).toBeUndefined();
});
