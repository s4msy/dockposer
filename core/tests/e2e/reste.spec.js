import { test, expect } from '../helpers/app.js';
import { OLD } from '../helpers/agent.js';

test.describe.configure({ mode: 'serial' });
const id = (c) => 'sha256:' + c.repeat(64);
const anon = 'f'.repeat(64);
const image = (i, more = {}) => ({ id: i, tagged: false, stacks: [], bytes: 1e9, created: 1_790_000_000, ...more });
const volume = (name, more = {}) => ({ name, anonymous: false, bytes: 2e6, created: '2026-08-01T00:00:00Z', ...more });
const deletes = (agent) => agent.calls.filter((c) => c.path === '/v1/leftovers/delete').map((c) => JSON.parse(c.body));

test.beforeEach(({ ready: { agent, db } }) => {
	agent.calls.length = 0;
	Object.assign(agent.state, {
		stuck: '', holdLeftovers: null,
		leftovers: {
			images: [
				image(id('a'), { name: 'nginx', stacks: ['immich'], bytes: 3e9 }),
				image(id('b')), // nur aus dem Gedächtnis zuzuordnen
				image(OLD), // nur aus der Update-Historie
				image(id('c'), { name: 'redis:7', tagged: true, stacks: ['immich', 'paperless'] }),
				image(id('d'), { name: 'golang:1', tagged: true }),
				image(id('e'))
			],
			containers: [{ id: 'c1', name: 'immich-redis-1', service: 'redis', stack: 'immich', state: 'running' }],
			volumes: [volume('immich_alt', { stack: 'immich' }), volume(anon, { anonymous: true, bytes: null }), volume('paperless2_db', { project: 'paperless2' })],
			folders: [{ stack: 'immich', name: 'postgres-14', bytes: 5e9, partial: true }],
			unchecked: ['kaputt'],
			owners: { images: {}, volumes: {} },
			pods: [{
				scope: 'user',
				images: [image('1a'.repeat(32), { name: 'nginx:1', stacks: ['nogon'], bytes: 2e9 }), image('2a'.repeat(32), { name: 'alpine:3', tagged: true })],
				containers: [], folders: [], unchecked: [], owners: { images: {}, volumes: {} },
				volumes: [volume('nogon-alt'), volume('raetsel')]
			}]
		}
	});
	db.prepare('delete from resource_owners').run();
	const add = db.prepare("insert into resource_owners(server_id,kind,ref,stack,seen_at,stack_kind) values(1,?,?,?,?,?)");
	const now = Math.floor(Date.now() / 1000);
	add.run('image', id('b'), 'immich', now, 'stack');
	add.run('volume', 'nogon-alt', 'nogon', now, 'pod');
	add.run('volume', 'raetsel', 'immich', now, 'stack'); // andere Art: zählt nicht
	add.run('volume', anon, 'weg', now, 'stack'); // Stack gibt es nicht mehr
	if (!db.prepare('select 1 from update_runs').get()) {
		const stack = db.prepare("select id from stacks where name='wiki'").get().id;
		db.prepare("insert into update_runs(stack_id,trigger,old_digests_json,started_at) values(?,'manual',?,?)").run(stack, JSON.stringify({ app: `docker.io/library/nginx@${OLD}` }), now);
	}
});

const openServer = async (page) => {
	await page.goto('/settings/servers');
	await page.getByText('Aufräumen', { exact: true }).click();
	// Zwischenspeicher aus dem vorigen Test umgehen
	await page.getByRole('button', { name: 'Neu prüfen' }).click();
	await expect(page.getByRole('button', { name: 'Neu prüfen' })).toBeEnabled();
};
const group = (page, title) => page.locator('details.group').filter({ has: page.locator('strong', { hasText: new RegExp(`^${title}$`) }) });

test('Server: jeder Rest steht beim richtigen Stack', async ({ page }) => {
	await openServer(page);
	await expect(page.locator('details.group summary strong')).toHaveText([
		'immich', 'immich, paperless', 'nogon', 'paperless2 (kein Stack mehr)', 'weg (kein Stack mehr)', 'wiki', 'Herkunft unbekannt', 'Herkunft unbekannt'
	]);
	await expect(group(page, 'nogon').locator('summary')).toContainText(/Podman\s+1 altes Image, 1 Volume/);
	await expect(group(page, 'Herkunft unbekannt').last()).toContainText('raetsel');
	await expect(group(page, 'immich').locator('summary')).toContainText('2 alte Images, 1 Container, 1 Volume, 1 Ordner');
	await expect(group(page, 'immich').locator('summary')).toContainText('4 GB');
	await expect(group(page, 'wiki').locator('summary')).toContainText('1 altes Image');
	await expect(page.getByText('Nicht geprüft, weil die Compose-Datei einen Fehler hat: kaputt')).toBeVisible();
});

test('Alle alten Images: ein Klick, ohne Volumes und ohne Images fremder Herkunft', async ({ page, ready }) => {
	await openServer(page);
	const button = page.getByRole('button', { name: /^Alle alten Images löschen/ });
	page.once('dialog', (d) => d.dismiss());
	await button.click();
	expect(deletes(ready.agent)).toEqual([]);
	page.once('dialog', (d) => d.accept());
	await button.click();
	await expect(page.getByRole('status')).toContainText('6 gelöscht. 8,4 GB frei geworden.');
	const [sent] = deletes(ready.agent);
	const pods = ready.agent.calls.filter((c) => c.path === '/v1/pods-leftovers/delete');
	expect(pods.map((c) => JSON.parse(c.body))).toEqual([{ images: ['1a'.repeat(32)], containers: [], volumes: [] }]);
	expect(sent.images.sort()).toEqual([id('a'), id('b'), id('c'), id('e'), OLD].sort());
	expect([...sent.volumes, ...sent.containers]).toEqual([]);
	await expect(button).toHaveCount(0);
	await expect(group(page, 'Herkunft unbekannt').first()).toContainText('golang:1');
});

test('Stack: Zeile mit Summe, Volumes nur einzeln und mit Rückfrage', async ({ page, ready }) => {
	await openServer(page); // frischer Stand
	await page.goto('/stacks/1/immich');
	const line = page.locator('summary', { hasText: 'Reste:' });
	await expect(line).toContainText('3 alte Images, 1 Container, 1 Volume, 1 Ordner · 5 GB');
	await line.click();
	await expect(page.getByText('mindestens 5 GB')).toBeVisible();
	await expect(page.getByText('Gemeinsam genutzt von immich, paperless:')).toBeVisible();
	const remove = page.getByRole('button', { name: 'Löschen: Volume immich_alt' });
	let asked = '';
	page.once('dialog', (d) => ((asked = d.message()), d.dismiss()));
	await remove.click();
	expect(asked.replaceAll('\u00a0', ' ')).toBe('Volume „immich_alt“ (2 MB) mit allen Daten endgültig löschen?');
	expect(deletes(ready.agent)).toEqual([]);
	ready.agent.state.stuck = 'immich_alt';
	page.once('dialog', (d) => d.accept());
	await remove.click();
	await expect(page.getByText('immich_alt: wird noch benutzt.')).toBeVisible();
	expect(deletes(ready.agent)).toEqual([{ images: [], containers: [], volumes: ['immich_alt'] }]);

	await page.goto('/stacks/1/getrennt');
	await expect(page.getByText('compose.yaml').first()).toBeVisible();
	await page.waitForTimeout(500);
	await expect(page.locator('summary', { hasText: 'Reste:' })).toHaveCount(0);
});

test('Handy: nichts ragt über den Rand', async ({ page }) => {
	await page.setViewportSize({ width: 375, height: 800 });
	await openServer(page);
	await page.evaluate(() => document.querySelectorAll('details.group').forEach((d) => (d.open = true)));
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
	if (process.env.SHOTS) await page.screenshot({ path: '/tmp/r-m.png', fullPage: true });
	await page.goto('/stacks/1/immich');
	await page.locator('summary', { hasText: 'Reste:' }).click();
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
	await page.setViewportSize({ width: 1400, height: 900 });
	if (process.env.SHOTS) await page.locator('details', { hasText: 'Reste:' }).screenshot({ path: '/tmp/r-d.png' });
});

test('Während eines Updates wird nichts gelöscht', async ({ ready }) => {
	let release;
	ready.agent.state.holdUpdate = new Promise((r) => (release = r));
	const Cookie = `dockposer_session=${await ready.login()}`;
	await (await ready.request('/api/agent/1/umzug/action/update', { method: 'POST', headers: { Cookie } })).body.cancel();
	const res = await ready.request('/api/leftovers/1', { method: 'POST', headers: { Cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ images: [id('a')] }) });
	expect(res.status).toBe(409);
	expect(deletes(ready.agent)).toEqual([]);
	release();
	await expect.poll(async () => (await (await ready.request('/api/updating', { headers: { Cookie } })).json()).length).toBe(0);
});

test('Herkunft wird gemerkt, bevor eine Aktion sie verwischt', async ({ ready }) => {
	ready.agent.state.owners = { images: { [id('9')]: ['immich'] }, volumes: { ['9'.repeat(64)]: 'immich' } };
	const Cookie = `dockposer_session=${await ready.login()}`;
	await (await ready.request('/api/agent/1/immich/action/up', { method: 'POST', headers: { Cookie } })).text();
	const order = ready.agent.calls.map((c) => c.path).filter((p) => /owners|\/up$/.test(p));
	expect(order).toEqual(['/v1/owners', '/v1/stacks/immich/up']);
	expect(ready.db.prepare("select kind, stack from resource_owners where ref like '%9999' order by kind").all()).toEqual([{ kind: 'image', stack: 'immich' }, { kind: 'volume', stack: 'immich' }]);
});

test('Langes Messen hält die Seite nicht auf', async ({ page, ready }) => {
	test.setTimeout(60_000);
	await openServer(page);
	let release;
	ready.agent.state.holdLeftovers = new Promise((r) => (release = r));
	await page.getByRole('button', { name: 'Neu prüfen' }).click();
	await expect(page.getByRole('button', { name: 'Wird gemessen …' })).toBeDisabled();
	await page.waitForResponse((r) => r.status() === 202, { timeout: 15_000 });
	release();
	await expect(page.getByRole('button', { name: 'Neu prüfen' })).toBeEnabled({ timeout: 15_000 });
});

test('Stack löschen: Volumes nur mit Haken', async ({ page, ready }) => {
	const { state, calls } = ready.agent;
	await page.goto('/stacks/1/wiki');
	await page.getByRole('button', { name: /^Stack löschen/ }).click();
	const box = page.getByRole('checkbox', { name: /Auch die Volumes mit allen Daten löschen: wiki_data \(1,8 GB\)/ });
	await expect(box).not.toBeChecked();
	await page.locator('#confirmName').fill('wiki');
	await box.check();
	state.leftovers.volumes.push(volume('wiki_data', { project: 'wiki' }));
	await page.locator('form[action="?/deleteStack"] button').click();
	await page.waitForURL(ready.url + '/');
	const order = calls.filter((c) => c.method === 'DELETE' || c.path.endsWith('/delete')).map((c) => `${c.method} ${c.path} ${c.body}`);
	expect(order).toEqual(['DELETE /v1/stacks/wiki ', 'POST /v1/leftovers/delete {"volumes":["wiki_data"]}']);
});

test('Pod: eigene Reste auf der Seite, Löschen geht an Podman', async ({ page, ready }) => {
	await openServer(page);
	await page.goto('/pods/1/nogon');
	const line = page.locator('summary', { hasText: 'Reste:' });
	await expect(line).toContainText('1 altes Image, 1 Volume · 2 GB');
	await line.click();
	await expect(page.getByText('Volumes, die der Pod nicht mehr nutzt')).toBeVisible();
	page.once('dialog', (d) => d.accept());
	await page.getByRole('button', { name: 'Löschen: Volume nogon-alt' }).click();
	await expect(page.getByText('1 gelöscht.')).toBeVisible();
	const sent = ready.agent.calls.filter((c) => c.path.endsWith('leftovers/delete'));
	expect(sent.map((c) => [c.path, JSON.parse(c.body).volumes])).toEqual([['/v1/pods-leftovers/delete', ['nogon-alt']]]);
});

test('Pod: Herkunft wird vor jeder Aktion gemerkt, denn danach fehlt der Container', async ({ ready }) => {
	ready.agent.state.owners = { images: {}, volumes: {}, pods: [{ scope: 'user', images: {}, volumes: { 'systemd-daten': 'nogon' } }] };
	const Cookie = `dockposer_session=${await ready.login()}`;
	await (await ready.request('/api/agent/1/nogon/action/stop?kind=pod', { method: 'POST', headers: { Cookie } })).text();
	expect(ready.agent.calls.map((c) => c.path).filter((p) => /owners|stop$/.test(p))).toEqual(['/v1/owners', '/v1/pods/nogon/stop']);
	expect(ready.db.prepare("select stack, stack_kind from resource_owners where ref='systemd-daten'").all()).toEqual([{ stack: 'nogon', stack_kind: 'pod' }]);
});

test('Pod löschen: Volumes nur mit Haken', async ({ page, ready }) => {
	const { state, calls } = ready.agent;
	await page.goto('/pods/1/ruht');
	await page.getByRole('button', { name: /^Pod löschen/ }).click();
	const box = page.getByRole('checkbox', { name: 'Auch die Volumes mit allen Daten löschen: systemd-ruht' });
	await expect(box).not.toBeChecked();
	await page.locator('#confirmName').fill('ruht');
	await box.check();
	state.leftovers.pods[0].volumes.push(volume('systemd-ruht'));
	await page.locator('form[action^="?/deletePod"] button').click();
	await page.waitForURL(ready.url + '/');
	expect(calls.filter((c) => c.method === 'DELETE' || c.path.endsWith('/delete')).map((c) => `${c.method} ${c.path} ${c.body}`)).toEqual([
		'DELETE /v1/pods/ruht ', 'POST /v1/pods-leftovers/delete {"volumes":["systemd-ruht"]}'
	]);
});

test('Antwortet Podman nicht, steht der Grund da und der Rest bleibt sichtbar', async ({ page, ready }) => {
	Object.assign(ready.agent.state.leftovers.pods[0], { problem: 'Quadlet-Generator nicht gefunden' });
	await openServer(page);
	await expect(page.getByText('Podman (rootless): Quadlet-Generator nicht gefunden')).toBeVisible();
	await expect(group(page, 'immich')).toBeVisible();
});
