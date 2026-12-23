import type { RequestHandler } from './$types';
import { error } from '@sveltejs/kit';
import { db } from '#lib/server/db/index.ts';
import { servers } from '#lib/server/db/schema.ts';
import { decrypt } from '#lib/server/crypto.ts';
import { fetchUsage } from '#lib/server/agents/client.ts';
import type { ServerUsage, StackKind } from '#lib/updates.ts';

const KIND: Record<string, StackKind> = { user: 'pod', root: 'podroot' };

/** Verbrauch aller Server für die Übersicht. Wer nicht antwortet, fehlt einfach. */
export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) error(401, 'nicht angemeldet');
	const list = await db.select().from(servers);
	const pairs = await Promise.all(
		list.map(async (server): Promise<[number, ServerUsage | null]> => {
			try {
				const usage = await fetchUsage(server.baseUrl, decrypt(server.agentTokenEnc));
				const items = Object.fromEntries(
					usage.items.map((i) => [`${KIND[i.scope ?? ''] ?? 'stack'}:${i.name}`, { cpu: i.cpu, mem: i.mem }])
				);
				return [server.id, { items, disk: usage.disk ?? null }];
			} catch {
				return [server.id, null]; // offline oder Agent älter als 0.9.4
			}
		})
	);
	return Response.json(Object.fromEntries(pairs));
};
