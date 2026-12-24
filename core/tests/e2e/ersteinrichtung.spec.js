import { test, expect, USER, PASSWORD } from '../helpers/app.js';

const TOKEN = 'cd'.repeat(32);
test.use({ coreEnv: { LOCAL_AGENT_TOKEN: TOKEN, LOCAL_SERVER_NAME: 'zuhause', STACKS_PATH: '/srv/stacks' } });

test('Nach dem Anlegen des Kontos ist der eigene Server schon eingetragen', async ({ core }) => {
	const res = await core.request('/setup', { form: { username: USER, password: PASSWORD }, headers: { Accept: 'text/html' } });
	expect(res.headers.get('location')).toBe('/');
	const servers = core.db.prepare('select name, base_url, stacks_path, agent_token_enc from servers').all();
	expect(servers).toHaveLength(1);
	expect(servers[0]).toMatchObject({ name: 'zuhause', base_url: 'http://agent:8720', stacks_path: '/srv/stacks' });
	expect(servers[0].agent_token_enc).not.toContain(TOKEN);
	const page = await (await core.request('/settings/servers', { headers: { Cookie: `dockposer_session=${core.cookieOf(res)}` } })).text();
	expect(page).toContain('zuhause');
	expect(page).not.toContain(TOKEN);
});
