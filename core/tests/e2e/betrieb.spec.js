import { test, expect } from '../helpers/app.js';

test.describe.configure({ mode: 'serial' });
const row = (page, name) => page.locator('a.row').filter({ hasText: name });
const updates = async (page, name) => (await row(page, name).locator('.clip').innerText()).replace(/\s+/g, ' ').trim();
const posts = (agent, part) => agent.calls.filter((c) => c.method !== 'GET' && c.path.includes(part));

test('Übersicht: Tabelle am Desktop, Liste auf dem Handy', async ({ page }) => {
	await page.goto('/');
	await expect(row(page, 'immich')).toContainText('läuft');
	await expect(row(page, 'immich')).toContainText('812');
	await expect(row(page, 'immich')).toContainText('3,5');
	await expect(row(page, 'wiki')).toContainText('gestoppt');
	await expect(row(page, 'paperless')).toContainText('teilweise');
	await page.setViewportSize({ width: 375, height: 800 });
	await expect(row(page, 'immich').locator('.clip')).toBeHidden();
});

test('Übersicht: Handy quer und Tablet zeigen die verkürzte Tabelle', async ({ page }) => {
	for (const [width, height] of [[667, 375], [844, 390], [768, 1024], [999, 700]]) {
		await page.setViewportSize({ width, height });
		await page.goto('/');
		await expect(row(page, 'immich').locator('.clip')).toBeVisible();
		await expect(row(page, 'immich')).toContainText('812');
		await expect(row(page, 'paperless').locator('.compact')).toHaveText(/1\/2/);
		await expect(row(page, 'immich').locator('.full').first()).toBeHidden();
		await expect(page.locator('.cols').first()).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth), `${width}px`).toBe(width);
		// Spaltenköpfe stehen über ihren Spalten
		const left = (sel) => page.locator(sel).first().evaluate((e) => Math.round(e.getBoundingClientRect().left));
		expect(Math.abs((await left('.cols > :nth-child(2)')) - (await left('a.row > .wide')))).toBeLessThan(2);
		if (process.env.SHOTS) await page.screenshot({ path: `/tmp/t-${width}.png` });
	}
	await page.setViewportSize({ width: 1000, height: 700 });
	await expect(row(page, 'immich').locator('.full').first()).toBeVisible();
	await expect(row(page, 'paperless').locator('.compact')).toBeHidden();
});

test('Aktion läuft zum Agent und zeigt die Ausgabe', async ({ page, ready }) => {
	await page.goto('/stacks/1/immich');
	await page.getByRole('button', { name: 'restart', exact: true }).click();
	await expect(page.locator('.term').first()).toContainText('fertig');
	expect(posts(ready.agent, '/immich/restart')).toHaveLength(1);
	// down fragt nach; Abbrechen führt nichts aus
	page.once('dialog', (d) => d.dismiss());
	await page.getByRole('button', { name: 'down', exact: true }).click();
	expect(posts(ready.agent, '/immich/down')).toHaveLength(0);
});

test('compose.yaml speichern, der Editor behält den Text', async ({ page, ready }) => {
	await page.goto('/stacks/1/immich');
	const form = page.locator('form[action="?/saveCompose"]');
	const editor = form.locator('textarea').first();
	const text = (await editor.inputValue()) + '# geändert\n';
	await editor.fill(text);
	await form.locator('button').last().click();
	await expect.poll(() => ready.agent.state.compose.immich.replaceAll('\r\n', '\n')).toBe(text);
	await expect(editor).toHaveValue(text);
});

test('Container aus anderem Ordner: gesperrt, außer die Übernahme ist gefahrlos', async ({ page, ready }) => {
	const button = (name) => page.getByRole('button', { name, exact: true });
	await page.goto('/');
	await expect(row(page, 'getrennt')).toContainText('anderer Ordner');

	await page.goto('/stacks/1/getrennt');
	await expect(page.getByText('/data liegt in /opt/docker/getrennt/data')).toBeVisible();
	await expect(button('Hierher übernehmen')).toHaveCount(0);
	for (const name of ['up -d', 'down']) await expect(button(name)).toBeDisabled();

	await page.goto('/stacks/1/umzug');
	await expect(button('up -d')).toBeDisabled();
	page.once('dialog', (d) => d.accept());
	await button('Hierher übernehmen').click();
	await expect(button('up -d')).toBeEnabled();
	expect(posts(ready.agent, '/umzug/adopt')).toHaveLength(1);
});

test('Pods: „automatisch" nur mit Timer und AutoUpdate, wartende Updates sichtbar', async ({ page }) => {
	for (const pod of ['nogon', 'freshrss']) {
		await page.goto(`/pods/1/${pod}`);
		await page.locator('form[action^="?/checkUpdates"] button').click();
		await expect(page.getByText('Letzter Check')).toBeVisible();
	}
	await expect(page.getByText('AutoUpdate=registry fehlt')).toHaveCount(0);
	await page.goto('/pods/1/nogon');
	await expect(page.getByText('AutoUpdate=registry fehlt')).toBeVisible();

	await page.goto('/');
	expect(await updates(page, 'nogon')).toBe('app · AutoUpdate fehlt');
	expect(await updates(page, 'freshrss')).toBe('app · automatisch');

	await page.goto('/pods/1/freshrss');
	await page.locator('form[action^="?/setTimer"] button').click();
	await expect(page.locator('form[action^="?/setTimer"] input[name=enabled]')).toHaveValue('1');
	await page.goto('/');
	expect(await updates(page, 'freshrss')).toBe('app');
});

test('Laufendes Update: Übersicht zeigt es, Knöpfe sind auch in anderen Fenstern gesperrt', async ({ page, ready }) => {
	let release;
	ready.agent.state.holdUpdate = new Promise((r) => (release = r));
	const Cookie = `dockposer_session=${await ready.login()}`;
	for (const [path, name] of [['/stacks/1/umzug', 'umzug'], ['/pods/1/nogon', 'nogon']]) {
		const kind = name === 'nogon' ? 'pod' : 'stack';
		const run = await ready.request(`/api/agent/1/${name}/action/update?kind=${kind}`, { method: 'POST', headers: { Cookie } });
		await run.body.cancel(); // Browser weg, das Update läuft weiter
		await page.goto(path);
		await expect(page.getByText('Gerade läuft ein Update')).toBeVisible();
		await expect(page.getByRole('button', { name: 'restart', exact: true })).toBeDisabled();
	}
	await page.goto('/');
	for (const name of ['umzug', 'nogon']) {
		await expect(row(page, name)).toContainText('Update läuft');
	}
	await expect(row(page, 'immich')).not.toContainText('Update läuft');
	await page.setViewportSize({ width: 375, height: 800 });
	await expect(row(page, 'umzug').locator('small').filter({ hasText: 'Update läuft' })).toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
	await page.setViewportSize({ width: 1400, height: 900 });
	release();
	// ohne Neuladen von Hand
	await expect(row(page, 'umzug')).not.toContainText('Update läuft', { timeout: 15_000 });
	await expect(row(page, 'nogon')).not.toContainText('Update läuft');
});

test('Alarm kommt über ntfy an; Ausfälle werden ehrlich gemeldet', async ({ page, ready }) => {
	const { agent, ntfy, db } = ready;
	const banner = page.getByRole('alert');
	await page.goto('/');
	await expect(banner).toContainText('Alarme erreichen dich nicht');
	db.prepare("insert into push_subscriptions(user_id,transport,ntfy_topic,created_at) values(1,'ntfy',?,1)").run(ntfy.url);
	await page.reload();
	await expect(banner).toHaveCount(0);

	// Der Core verbindet sich spätestens nach 30 s mit einem neuen Server
	await expect.poll(agent.connected, { timeout: 40_000 }).toBe(true);
	// (nicht immich: nach einer eigenen Aktion schweigen Alarme zwei Minuten)
	agent.event('health_status: unhealthy', 'paperless-app-1', 'paperless');
	await expect.poll(() => ntfy.received.length).toBe(1);
	expect(ntfy.received[0]).toMatchObject({ topic: 'test', priority: 3 });
	expect(ntfy.received[0].message).toContain('paperless-app-1');

	// Container fremder Projekte gehen Dockposer nichts an
	agent.event('health_status: unhealthy', 'fremd-1', 'fremd');

	const testPush = async () => {
		await page.goto('/settings');
		const done = page.waitForResponse((r) => r.url().includes('/testPush'));
		await page.locator('form[action="?/testPush"] button').click();
		await done;
		await page.goto('/');
	};
	await page.waitForTimeout(1100); // Zeitstempel sind sekundengenau, der Fehler muss nach dem Erfolg liegen
	for (const [status, body, reason] of [[403, '{}', 'ntfy antwortete 403'], [200, '<html>Login</html>', 'kein ntfy']]) {
		Object.assign(ntfy, { status, body });
		await testPush();
		await expect(page.locator('a.card')).toContainText(reason);
	}
	Object.assign(ntfy, { status: 200, body: '{"id":"1"}' });
	await page.waitForTimeout(1100);
	await testPush();
	await expect(banner).toHaveCount(0);
	expect(ntfy.received.filter((m) => m.message.includes('fremd-1'))).toEqual([]);
});

test('Kurzer ntfy-Ausfall: der Alarm wird nachgeliefert', async ({ ready: { agent, ntfy } }) => {
	ntfy.received.length = 0;
	ntfy.status = 503;
	agent.event('oom', 'paperless-app-1', 'paperless');
	await expect.poll(() => ntfy.received.length).toBe(1);
	ntfy.status = 200;
	await expect.poll(() => ntfy.received.length, { timeout: 10_000 }).toBe(2);
});

test('Verstummter Agent wird gemeldet', async ({ ready: { agent, ntfy } }) => {
	test.setTimeout(180_000);
	ntfy.received.length = 0;
	agent.state.frozen = true;
	await expect.poll(() => ntfy.received.map((m) => m.message).join(), { timeout: 150_000 }).toMatch(/testserver.*(unreachable|nicht erreichbar)|nicht erreichbar.*testserver/);
	agent.state.frozen = false;
});
