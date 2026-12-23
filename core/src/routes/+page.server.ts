import type { PageServerLoad } from './$types';
import { publicServer } from '#lib/server/agents/public.ts';
import { requireUser } from '#lib/server/guards.ts';
import { db } from '#lib/server/db/index.ts';
import { and, count, gte, inArray, isNull, max, ne } from 'drizzle-orm';
import type { UpdateEntry } from '#lib/updates.ts';
import { alerts, servers as serversTable, updateRuns } from '#lib/server/db/schema.ts';
import { syncAll } from '#lib/server/agents/sync.ts';
import { fetchUnmanaged, foreignDirsOf } from '#lib/server/agents/client.ts';
import { isUpdating } from '#lib/server/updates/running.ts';
import { decrypt } from '#lib/server/crypto.ts';

export const load: PageServerLoad = async ({ locals }) => {
	const user = requireUser(locals);

	const serverList = await db.select().from(serversTable);
	// Sync und Unmanaged-Abfrage laufen nebeneinander statt nacheinander —
	// spart bei mehreren Servern eine komplette Roundtrip-Runde.
	const [, unmanagedPairs] = await Promise.all([
		syncAll(),
		Promise.all(
			serverList.map(async (server) => {
				try {
					const list = await fetchUnmanaged(server.baseUrl, decrypt(server.agentTokenEnc));
					return [server.id, list] as const;
				} catch {
					// Alte Agents kennen die Route nicht, offline-Server antworten gar nicht
					return [server.id, []] as const;
				}
			})
		)
	]);
	const unmanaged = Object.fromEntries(unmanagedPairs);

	// Nach dem Sync frisch aus dem Cache lesen
	const servers = await db.query.servers.findMany({ orderBy: (s, { asc }) => [asc(s.name)] });
	const stacks = await db.query.stacks.findMany({ orderBy: (s, { asc }) => [asc(s.name)] });

	// Jüngster Update-Lauf je Stack
	const latest = db.select({ id: max(updateRuns.id) }).from(updateRuns).groupBy(updateRuns.stackId);
	const lastRuns = new Map(
		(
			await db
				.select({
					stackId: updateRuns.stackId,
					result: updateRuns.result,
					startedAt: updateRuns.startedAt,
					finishedAt: updateRuns.finishedAt
				})
				.from(updateRuns)
				.where(inArray(updateRuns.id, latest))
		).map((r) => [r.stackId, r])
	);
	const openAlerts = new Map(
		(
			await db
				.select({ stackId: alerts.stackId, n: count() })
				.from(alerts)
				.where(and(isNull(alerts.resolvedAt), isNull(alerts.acknowledgedAt), ne(alerts.severity, 'info')))
				.groupBy(alerts.stackId)
		).map((r) => [r.stackId, r.n])
	);

	const stacksWithMeta = stacks.map((s) => {
		let updates: { service: string; from?: string; to?: string }[] = [];
		// Pods: Der Timer aktualisiert nur Container mit AutoUpdate=
		let noAuto = 0;
		let checkedServices = 0;
		try {
			const entries: UpdateEntry[] = s.updatesJson ? JSON.parse(s.updatesJson) : [];
			checkedServices = entries.length;
			noAuto = entries.filter((e) => e.noAutoUpdate).length;
			updates = entries
				.filter((e) => e.status === 'update' || e.status === 'noauto')
				.map((e) => ({ service: e.service, from: e.oldMeta?.version, to: e.newMeta?.version }));
		} catch {
			/* alter/kaputter Cache-Eintrag — kein Badge */
		}
		const run = lastRuns.get(s.id);
		return {
			id: s.id,
			serverId: s.serverId,
			name: s.name,
			kind: s.kind,
			state: s.state,
			updating: isUpdating(s.serverId, s.kind, s.name),
			drift: s.drift,
			servicesRunning: s.servicesRunning,
			servicesTotal: s.servicesTotal,
			automatic: s.updatePolicy !== 'manual' && (s.kind === 'stack' || noAuto < checkedServices),
			noAuto: noAuto > 0,
			checked: !!s.lastUpdateCheck,
			updates,
			lastRun: run?.finishedAt ? { at: run.finishedAt, result: run.result } : null,
			openAlerts: openAlerts.get(s.id) ?? 0,
			foreignDirs: s.kind === 'stack' ? foreignDirsOf(s.name, unmanaged[s.serverId] ?? []) : []
		};
	});

	// Optional: Stacks ausblenden, von denen nichts läuft (Ordner vorhanden,
	// Container gestoppt oder weggeräumt). Nie stillschweigend — die Anzahl
	// wird pro Server angezeigt, damit nichts unbemerkt verschwindet.
	const hideStopped = user.hideStoppedStacks;

	// Stacks mit einem Problem dürfen NIE ausgeblendet werden. Ein Stack, der
	// wegen eines fehlgeschlagenen Updates unten liegt, ist genau der, den man
	// sehen muss — ihn zu verstecken war der gefährlichste Fall dieser Funktion.
	// Nur AKTUELLE Probleme halten einen gestoppten Stack sichtbar. Ohne die
	// Zeitgrenze würde ein Monate alter, nie quittierter Alert den Stack für
	// immer einblenden — genau das war beim ersten Wurf der Fall.
	const RECENT_MS = 7 * 24 * 3600 * 1000;
	const since = new Date(Date.now() - RECENT_MS);
	const troubled = new Set<number>();
	if (hideStopped) {
		const stackIds = stacksWithMeta.map((s) => s.id);
		if (stackIds.length > 0) {
			// a) jüngster Update-Lauf ging schief und liegt nicht lange zurück
			for (const run of lastRuns.values()) {
				if (run.result !== 'success' && run.startedAt >= since) troubled.add(run.stackId);
			}
			// b) offener, noch nicht quittierter Alert aus den letzten Tagen.
			//    Nur Warnungen und Kritisches. Eine Info-Meldung ist kein Problem,
			//    das Sichtbarkeit erzwingen darf — sonst hebelt ausgerechnet
			//    „neue Version verfügbar" den Ausblenden-Filter aus.
			for (const row of await db
				.select({ stackId: alerts.stackId })
				.from(alerts)
				.where(
					and(
						isNull(alerts.resolvedAt),
						isNull(alerts.acknowledgedAt),
						ne(alerts.severity, 'info'),
						gte(alerts.firedAt, since),
						inArray(alerts.stackId, stackIds)
					)
				)) {
				if (row.stackId != null) troubled.add(row.stackId);
			}
		}
	}

	const hiddenPerServer: Record<number, number> = {};
	const visibleStacks = stacksWithMeta.filter((s) => {
		if (!hideStopped || s.state !== 'stopped' || s.updating) return true;
		if (troubled.has(s.id)) return true; // Problemfälle bleiben sichtbar
		hiddenPerServer[s.serverId] = (hiddenPerServer[s.serverId] ?? 0) + 1;
		return false;
	});

	// Zustand des Alarmwegs. Ein Werkzeug, das nicht mehr benachrichtigen kann,
	// muss das dort sagen, wo man täglich hinsieht — nicht in den Einstellungen.
	const { pushHealth } = await import('#lib/server/push/dispatch.ts');
	const push = await pushHealth();

	return {
		servers: servers.map(publicServer),
		stacks: visibleStacks,
		unmanaged,
		hiddenPerServer,
		hideStopped,
		push: { total: push.total, failing: push.failing, lastError: push.lastError, lastErrorAt: push.lastErrorAt }
	};
};
