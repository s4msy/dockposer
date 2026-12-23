import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseImageRef, registryDigest, imageMeta, releasesUrl } from '../../src/lib/server/updates/registry.ts';

const realFetch = globalThis.fetch;
afterEach(() => (globalThis.fetch = realFetch));

test('Image-Namen zerlegen', () => {
	const ref = (s) => { const r = parseImageRef(s); return [r.host, r.repo, r.tag, r.explicitTag, r.digest]; };
	assert.deepEqual(ref('nginx'), ['registry-1.docker.io', 'library/nginx', 'latest', false, undefined]);
	assert.deepEqual(ref('ghcr.io/a/b:v1'), ['ghcr.io', 'a/b', 'v1', true, undefined]);
	assert.deepEqual(ref('localhost:5000/x'), ['localhost:5000', 'x', 'latest', false, undefined]);
	assert.deepEqual(ref('a/b:1@sha256:ff'), ['registry-1.docker.io', 'a/b', '1', true, 'sha256:ff']);
});

/** Registry, die zur Anmeldung an `realm` verweist. Liefert die dort angekommene Anmeldung. */
async function loginSentTo(host, realm) {
	let sent;
	globalThis.fetch = async (url, init = {}) => {
		if (String(url).startsWith(realm)) {
			sent = init.headers.Authorization ?? 'anonym';
			return new Response('{"token":"t"}');
		}
		return init.headers.Authorization
			? new Response(null, { headers: { 'docker-content-digest': 'sha256:ok' } })
			: new Response(null, { status: 401, headers: { 'www-authenticate': `Bearer realm="${realm}",service="x"` } });
	};
	await registryDigest(parseImageRef(`${host}/a/b:1`), { username: 'u', secret: 's' });
	return sent;
}

test('Zugangsdaten gehen nur verschlüsselt und nur an die eigene Domain', async (t) => {
	t.mock.method(console, 'warn', () => {});
	assert.match(await loginSentTo('docker.io', 'https://auth.docker.io/token'), /^Basic /);
	assert.match(await loginSentTo('registry.example.com', 'https://gitlab.example.com/jwt'), /^Basic /);
	assert.equal(await loginSentTo('registry.example.com', 'https://evil.net/token'), 'anonym');
	assert.equal(await loginSentTo('10.0.0.5', 'https://10.9.0.5/token'), 'anonym');
	assert.equal(await loginSentTo('registry.example.com', 'http://registry.example.com/token'), undefined);
});

test('Übergroße Antworten werden verworfen', async () => {
	globalThis.fetch = async () => new Response('"' + 'x'.repeat(9_000_000) + '"');
	assert.equal(await imageMeta(parseImageRef('a/b:1'), 'sha256:ff'), null);
});

test('Release-Links nur mit http(s)', () => {
	assert.equal(releasesUrl('https://github.com/a/b.git'), 'https://github.com/a/b/releases');
	assert.equal(releasesUrl('javascript:alert(1)//a/b'), undefined);
});
