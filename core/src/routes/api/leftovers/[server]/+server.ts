import type { RequestHandler } from './$types';
import { error } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.ts';
import { servers } from '#lib/server/db/schema.ts';
import { decrypt } from '#lib/server/crypto.ts';
import { AgentError, fetchStackVolumes } from '#lib/server/agents/client.ts';
import { agentTooOld, getLeftovers, removeLeftovers, UpdateRunning } from '#lib/server/leftovers.ts';
import { isPodKind, type StackKind } from '#lib/updates.ts';
import { translator } from '#lib/i18n/index.ts';

async function loadServer(id: string) {
	const [server] = await db.select().from(servers).where(eq(servers.id, Number(id)));
	if (!server) error(404, 'Server nicht gefunden');
	return server;
}

function explain(e: unknown, locale: App.Locals['locale']): never {
	const t = translator(locale);
	if (e instanceof UpdateRunning) error(409, t('left.updateRunning'));
	if (agentTooOld(e)) error(502, t('left.agentOld'));
	error(502, e instanceof AgentError ? e.message : t('stack.unknownError'));
}

const kindFrom = (v: unknown): StackKind => (typeof v === 'string' && isPodKind(v) ? v : 'stack');

/** Reste des Servers; 202, solange noch gemessen wird. Mit ?volumesOf=… die Volumes eines Stacks. */
export const GET: RequestHandler = async ({ locals, params, url }) => {
	if (!locals.user) error(401, 'nicht angemeldet');
	const server = await loadServer(params.server);
	const stack = url.searchParams.get('volumesOf');
	try {
		if (stack) return Response.json(await fetchStackVolumes(server.baseUrl, decrypt(server.agentTokenEnc), stack, kindFrom(url.searchParams.get('kind'))));
		// Nicht minutenlang offen halten: Ein Proxy davor bräche ab
		const report = await Promise.race([
			getLeftovers(server, url.searchParams.has('fresh')),
			new Promise<null>((r) => setTimeout(r, 10_000, null))
		]);
		return report ? Response.json(report) : new Response(null, { status: 202 });
	} catch (e) {
		explain(e, locals.locale);
	}
};

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export const POST: RequestHandler = async ({ locals, params, request }) => {
	if (!locals.user) error(401, 'nicht angemeldet');
	const server = await loadServer(params.server);
	const body = await request.json().catch(() => null);
	if (!body || typeof body !== 'object') error(400, 'ungültige Anfrage');
	try {
		return Response.json(
			await removeLeftovers(server, { kind: kindFrom(body.kind), images: strings(body.images), containers: strings(body.containers), volumes: strings(body.volumes) })
		);
	} catch (e) {
		explain(e, locals.locale);
	}
};
