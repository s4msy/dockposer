import type { Actions, PageServerLoad } from './$types';
import { fail } from '@sveltejs/kit';
import { randomBytes } from 'crypto';
import { db } from '#lib/server/db/index.ts';
import { servers } from '#lib/server/db/schema.ts';
import { eq } from 'drizzle-orm';
import { publicServer } from '#lib/server/agents/public.ts';
import { requireUser } from '#lib/server/guards.ts';
import { translator, type Translator } from '#lib/i18n/index.ts';
import { checkHealth, fetchPruneInfo, runPrune, AgentError } from '#lib/server/agents/client.ts';
import { localZone, parseHhMm } from '#lib/server/alerts/quiet.ts';
import { decrypt, encrypt } from '#lib/server/crypto.ts';

/** ssh://user@host[:port] — fängt insbesondere den Doppelpunkt-Tippfehler ab. */
function validateSshUrl(
	raw: string,
	t: Translator
): { ok: true; value: string | null } | { ok: false; error: string } {
	const value = raw.trim();
	if (!value) return { ok: true, value: null };
	if (!value.startsWith('ssh://')) return { ok: false, error: t('servers.sshPrefix') };
	const rest = value.slice(6);
	if (!rest.includes('@') && rest.includes(':') && !/:\d{1,5}$/.test(rest)) {
		return { ok: false, error: t('servers.sshColonTypo') };
	}
	if (!/^(?:[\w.-]+@)?[\w.-]+(?::\d{1,5})?$/.test(rest)) {
		return { ok: false, error: t('servers.sshFormat') };
	}
	return { ok: true, value };
}

export const load: PageServerLoad = async ({ locals }) => {
	requireUser(locals);
	const list = await db.query.servers.findMany({ orderBy: (s, { asc }) => [asc(s.name)] });
	// Die Zeitzone gehört sichtbar dazu: Das tägliche Fenster wird in der Zeit des
	// Core-Containers ausgewertet, und die ist ohne TZ-Variable UTC. Wer 06:00
	// einträgt und Berlin meint, soll das hier sofort sehen.
	return { servers: list.map(publicServer), timeZone: localZone };
};

export const actions: Actions = {
	add: async ({ locals, request }) => {
		requireUser(locals);
		const t = translator(locals.locale);
		const form = await request.formData();
		const name = String(form.get('name') ?? '').trim();
		const baseUrl = String(form.get('baseUrl') ?? '').trim().replace(/\/$/, '');
		const stacksPath = String(form.get('stacksPath') ?? '').trim() || '~/stacks';
		const sshCheck = validateSshUrl(String(form.get('sshUrl') ?? ''), t);
		if (!sshCheck.ok) return fail(400, { error: sshCheck.error });
		const sshUrl = sshCheck.value;

		if (!name) return fail(400, { error: t('servers.nameMissing') });
		if (!/^https?:\/\//.test(baseUrl)) return fail(400, { error: t('servers.urlInvalid') });
		const [existing] = await db.select().from(servers).where(eq(servers.name, name));
		if (existing) return fail(400, { error: t('servers.exists', { name }) });

		// Token: entweder vorgegeben (lokaler Agent aus .env) oder frisch generiert.
		// Anzeige nur bei generierten Tokens — vorgegebene kennt der User schon.
		const customToken = String(form.get('token') ?? '').trim();
		if (customToken && !/^[a-f0-9]{64}$/i.test(customToken)) {
			return fail(400, { error: t('servers.tokenInvalid') });
		}
		const token = customToken || randomBytes(32).toString('hex');
		const [server] = await db
			.insert(servers)
			.values({ name, baseUrl, stacksPath, sshUrl, agentTokenEnc: encrypt(token) })
			.returning();
		return { created: { id: server.id, name, token: customToken ? null : token } };
	},

	edit: async ({ locals, request }) => {
		requireUser(locals);
		const t = translator(locals.locale);
		const form = await request.formData();
		const id = Number(form.get('id'));
		const name = String(form.get('name') ?? '').trim();
		const baseUrl = String(form.get('baseUrl') ?? '').trim().replace(/\/$/, '');
		const stacksPath = String(form.get('stacksPath') ?? '').trim() || '~/stacks';
		const newToken = String(form.get('token') ?? '').trim();

		const [server] = await db.select().from(servers).where(eq(servers.id, id));
		if (!server) return fail(404, { error: t('stack.serverNotFound') });
		if (!name) return fail(400, { error: t('servers.nameMissing') });
		if (!/^https?:\/\//.test(baseUrl)) return fail(400, { error: t('servers.urlInvalid') });
		if (newToken && !/^[a-f0-9]{64}$/i.test(newToken)) {
			return fail(400, { error: t('servers.tokenInvalid') });
		}
		const [clash] = await db.select({ id: servers.id }).from(servers).where(eq(servers.name, name));
		if (clash && clash.id !== id) return fail(400, { error: t('servers.exists', { name }) });

		await db
			.update(servers)
			.set({
				name,
				baseUrl,
				stacksPath,
				// Leeres Feld heißt „Token unverändert" — sonst müsste man ihn zum
				// Ändern der URL jedes Mal heraussuchen.
				...(newToken ? { agentTokenEnc: encrypt(newToken) } : {})
			})
			.where(eq(servers.id, id));

		// Die laufende Event-Verbindung zeigt noch auf das alte Ziel.
		const { restartServerListener } = await import('#lib/server/alerts/listener.ts');
		restartServerListener(id);
		return { edited: id };
	},

	setSsh: async ({ locals, request }) => {
		requireUser(locals);
		const t = translator(locals.locale);
		const form = await request.formData();
		const id = Number(form.get('id'));
		const sshCheck = validateSshUrl(String(form.get('sshUrl') ?? ''), t);
		if (!sshCheck.ok) return fail(400, { error: sshCheck.error });
		await db.update(servers).set({ sshUrl: sshCheck.value }).where(eq(servers.id, id));
		return { sshSaved: id };
	},

	pruneInfo: async ({ locals, request }) => {
		requireUser(locals);
		const t = translator(locals.locale);
		const form = await request.formData();
		const id = Number(form.get('id'));
		const [server] = await db.select().from(servers).where(eq(servers.id, id));
		if (!server) return fail(404, { error: t('stack.serverNotFound') });
		try {
			const info = await fetchPruneInfo(server.baseUrl, decrypt(server.agentTokenEnc));
			return { prune: { id, images: info.images, bytes: info.bytes, done: false } };
		} catch (e) {
			return fail(502, { error: e instanceof AgentError ? e.message : String(e) });
		}
	},

	prune: async ({ locals, request }) => {
		requireUser(locals);
		const t = translator(locals.locale);
		const form = await request.formData();
		const id = Number(form.get('id'));
		const [server] = await db.select().from(servers).where(eq(servers.id, id));
		if (!server) return fail(404, { error: t('stack.serverNotFound') });
		try {
			const res = await runPrune(server.baseUrl, decrypt(server.agentTokenEnc));
			return { prune: { id, images: res.images, bytes: res.bytes, done: true } };
		} catch (e) {
			return fail(502, { error: e instanceof AgentError ? e.message : String(e) });
		}
	},

	mute: async ({ locals, request }) => {
		requireUser(locals);
		const form = await request.formData();
		const id = Number(form.get('id'));
		const minutes = Number(form.get('minutes') ?? 0);
		// minutes = 0 hebt die Stummschaltung auf
		const until = minutes > 0 ? new Date(Date.now() + minutes * 60_000) : null;
		await db.update(servers).set({ mutedUntil: until }).where(eq(servers.id, id));
		return { muteSaved: id };
	},

	setQuiet: async ({ locals, request }) => {
		requireUser(locals);
		const t = translator(locals.locale);
		const form = await request.formData();
		const id = Number(form.get('id'));
		const raw = String(form.get('quietFrom') ?? '').trim();
		const minutes = Math.min(Math.max(Number(form.get('quietMinutes') ?? 15), 1), 720);
		if (raw && parseHhMm(raw) === null) return fail(400, { error: t('servers.quietInvalid') });
		await db
			.update(servers)
			.set({ quietFrom: raw || null, quietMinutes: minutes })
			.where(eq(servers.id, id));
		return { quietSaved: id };
	},

	remove: async ({ locals, request }) => {
		requireUser(locals);
		const id = Number((await request.formData()).get('id'));
		await db.delete(servers).where(eq(servers.id, id));
		return { removed: true };
	},

	test: async ({ locals, request }) => {
		requireUser(locals);
		const t = translator(locals.locale);
		const id = Number((await request.formData()).get('id'));
		const [server] = await db.select().from(servers).where(eq(servers.id, id));
		if (!server) return fail(404, { error: t('stack.serverNotFound') });
		try {
			const health = await checkHealth(server.baseUrl, decrypt(server.agentTokenEnc));
			await db.update(servers).set({ status: 'online', lastSeenAt: new Date() }).where(eq(servers.id, id));
			return {
				testResult: {
					id,
					ok: true,
					message: t('servers.healthOk', {
						version: health.version,
						docker: health.docker_version,
						free: (health.disk.free_bytes / 1e9).toFixed(1)
					})
				}
			};
		} catch (e) {
			await db.update(servers).set({ status: 'offline' }).where(eq(servers.id, id));
			const msg = e instanceof AgentError ? e.message : t('stack.unknownError');
			return fail(502, { testResult: { id, ok: false, message: msg } });
		}
	}
};
