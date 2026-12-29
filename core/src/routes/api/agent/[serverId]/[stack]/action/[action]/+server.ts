import type { RequestHandler } from './$types';
import { error } from '@sveltejs/kit';
import { db } from '#lib/server/db/index.ts';
import { servers } from '#lib/server/db/schema.ts';
import { eq } from 'drizzle-orm';
import { decrypt } from '#lib/server/crypto.ts';
import { agentStream, agentBase, AgentError } from '#lib/server/agents/client.ts';
import { isPodKind, type StackKind } from '#lib/updates.ts';
import { engine } from '#lib/server/alerts/engine.ts';
import { recordUpdateRun } from '#lib/server/updates/run.ts';
import { markUpdating } from '#lib/server/updates/running.ts';
import { forgetLeftovers, rememberOwners } from '#lib/server/leftovers.ts';
import { checkStackUpdates } from '#lib/server/updates/checker.ts';
import { syncUpdateAlert } from '#lib/server/updates/notify.ts';

const ALLOWED = new Set(['up', 'down', 'pull', 'restart', 'update', 'adopt']);
// Pods laufen über systemd — andere Verben; Update über `podman auto-update`
const ALLOWED_POD = new Set(['start', 'stop', 'restart', 'update']);

export const POST: RequestHandler = async ({ locals, params, url }) => {
	if (!locals.user) error(401, 'nicht angemeldet');
	const kindParam = url.searchParams.get('kind') ?? 'stack';
	const isPod = isPodKind(kindParam);
	const kind: StackKind = isPod ? (kindParam as StackKind) : 'stack';
	if (!(isPod ? ALLOWED_POD : ALLOWED).has(params.action)) error(400, 'unbekannte Aktion');

	const [server] = await db.select().from(servers).where(eq(servers.id, Number(params.serverId)));
	if (!server) error(404, 'Server nicht gefunden');

	// Eigene Aktionen sollen keine Exit-Alerts auslösen (Projektname = normalisierter Ordnername)
	engine.suppress(server.id, params.stack.toLowerCase().replace(/[^a-z0-9_-]/g, ''));
	// Was der Container jetzt benutzt, ist danach vielleicht ein Rest
	if (isPod || params.action !== 'restart') await rememberOwners(server); // Pods verlieren ihren Container bei jedem Neustart
	try {
		const upstream = await agentStream(
			server.baseUrl,
			decrypt(server.agentTokenEnc),
			`${agentBase(kind)}/${encodeURIComponent(params.stack)}/${params.action}${kind === 'podroot' ? '?scope=root' : ''}`
		);

		let body = upstream.body!;
		if (params.action === 'update') {
			// Der Mitschnitt läuft im Hintergrund weiter, auch wenn der Browser abbricht.
			// Vorher hing das Lesen am `pull` des Client-Streams: Bildschirm aus, Tab in den
			// Hintergrund oder WLAN→Mobilfunk beendete den Stream, `cancel` kappte damit die
			// Verbindung zum Agent mitten im Stabilisierungsfenster — und weil kein
			// `event: result` mehr ankam, wurde ein erfolgreiches Update als fehlgeschlagen
			// verbucht (Push: „Update-Lauf ohne Ergebnis abgebrochen").
			const startedAt = new Date();
			const finished = markUpdating(server.id, kind, params.stack);
			const decoder = new TextDecoder();
			const reader = upstream.body!.getReader();
			let buffer = '';
			// Halter statt loser Variable: Der Controller wird erst im Callback gesetzt,
			// die Kontrollflussanalyse sähe ihn sonst dauerhaft als null.
			const sink: { client: ReadableStreamDefaultController<Uint8Array> | null } = { client: null };
			let queued = 0;

			body = new ReadableStream({
				start(controller) {
					sink.client = controller;
				},
				cancel() {
					// Nur den Weg zum Browser aufgeben — der Lauf läuft weiter.
					sink.client = null;
				}
			}) as typeof body;

			void (async () => {
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						buffer += decoder.decode(value, { stream: true });
						if (buffer.length > 40_000) buffer = buffer.slice(-30_000);
						if (sink.client) {
							try {
								// Ohne Gegendruck: Wenn der Browser nicht mehr abholt, nicht
								// unbegrenzt puffern — der Mitschnitt ist das Wichtige.
								queued += value.byteLength;
								if (queued > 2_000_000) throw new Error('Client-Puffer voll');
								sink.client.enqueue(value);
							} catch {
								sink.client = null;
							}
						}
					}
					sink.client?.close();
				} catch (e) {
					buffer += `\nStream abgebrochen: ${e}`;
					try {
						sink.client?.close();
					} catch {
						/* Client war schon weg */
					}
				} finally {
					await recordUpdateRun(server.id, params.stack, 'manual', buffer, startedAt, kind).catch((e) =>
						console.error('[updates] Aufzeichnung fehlgeschlagen:', e)
					);
					finished();
					forgetLeftovers(server.id);
					// Frisch nachprüfen: Der Feed stimmt sofort, und eine offene
					// „Update verfügbar"-Meldung verschwindet, statt bis zum nächsten
					// Prüflauf (Default 6 h) im Alert-Center stehen zu bleiben.
					await checkStackUpdates(server, params.stack, kind)
						.then((entries) => syncUpdateAlert(server.id, params.stack, entries, 'manual', false))
						.catch((e) => console.warn('[updates] Nachprüfung fehlgeschlagen:', e));
				}
			})();
		}

		if (params.action !== 'update') {
			body = body.pipeThrough(new TransformStream({ flush: () => forgetLeftovers(server.id) })) as typeof body;
		}

		return new Response(body, {
			headers: {
				'Content-Type': 'text/event-stream',
				'Cache-Control': 'no-cache',
				'X-Accel-Buffering': 'no'
			}
		});
	} catch (e) {
		const msg = e instanceof AgentError ? e.message : 'Agent-Fehler';
		error(502, msg);
	}
};
