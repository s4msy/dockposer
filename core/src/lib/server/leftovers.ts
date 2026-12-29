// Reste je Stack und Pod: fragt den Agent und ergänzt, was Docker vergisst.
//
// Nach einem Update kennt Docker von einem alten Image oft nur noch die ID,
// und ein Volume ohne Namen verrät nie, wozu es gehörte. Solange beides in
// Benutzung ist, lässt es sich zuordnen — das merken wir uns in resource_owners.
import { and, eq, inArray, lt } from 'drizzle-orm';
import { db } from '#lib/server/db/index.ts';
import { resourceOwners, servers, stacks, updateRuns } from '#lib/server/db/schema.ts';
import { decrypt } from '#lib/server/crypto.ts';
import { AgentError, deleteLeftovers, fetchLeftovers, fetchOwners, type AgentLeftovers, type AgentOwners, type ServerLeftovers } from '#lib/server/agents/client.ts';
import { updatingKeys } from '#lib/server/updates/running.ts';
import type { StackKind } from '#lib/updates.ts';
import type { LeftoverGroup, LeftoverReport, LeftoverRequest, LeftoverResult } from '#lib/leftovers.ts';

type Server = typeof servers.$inferSelect;

const KEEP_MS = 60 * 60_000;
const FORGET_MS = 2 * 365 * 24 * 60 * 60_000;

const kindOfScope = (scope: 'user' | 'root'): StackKind => (scope === 'root' ? 'podroot' : 'pod');

function store(serverId: number, stackKind: StackKind, owners: AgentOwners) {
	const rows = [
		...Object.entries(owners.images).flatMap(([ref, names]) => names.map((stack) => ({ ref, stack, kind: 'image' as const }))),
		...Object.entries(owners.volumes).map(([ref, stack]) => ({ ref, stack, kind: 'volume' as const }))
	].map((r) => ({ ...r, serverId, stackKind, seenAt: new Date() }));
	db.transaction((tx) => {
		for (const row of rows) {
			tx.insert(resourceOwners)
				.values(row)
				.onConflictDoUpdate({
					target: [resourceOwners.serverId, resourceOwners.kind, resourceOwners.ref, resourceOwners.stack, resourceOwners.stackKind],
					set: { seenAt: row.seenAt }
				})
				.run();
		}
		tx.delete(resourceOwners).where(lt(resourceOwners.seenAt, new Date(Date.now() - FORGET_MS))).run();
	});
}

/** Vor allem, was Container ersetzt. Scheitert still: Die Zuordnung ist Beiwerk. */
export async function rememberOwners(server: Server): Promise<void> {
	try {
		const owners = await fetchOwners(server.baseUrl, decrypt(server.agentTokenEnc));
		store(server.id, 'stack', owners);
		for (const pod of owners.pods ?? []) store(server.id, kindOfScope(pod.scope), pod);
	} catch {
		/* offline oder Agent älter als 0.9.8 */
	}
}

/** Alte Digests aus der Update-Historie: ordnet auch Images von früher zu. */
async function historyOwners(serverId: number, kind: StackKind): Promise<Map<string, string>> {
	const runs = await db
		.select({ stack: stacks.name, old: updateRuns.oldDigestsJson })
		.from(updateRuns)
		.innerJoin(stacks, eq(updateRuns.stackId, stacks.id))
		.where(and(eq(stacks.serverId, serverId), eq(stacks.kind, kind)));
	const map = new Map<string, string>();
	for (const run of runs) {
		try {
			for (const ref of Object.values(JSON.parse(run.old ?? '{}') as Record<string, string>)) {
				const digest = /sha256:[0-9a-f]{64}/.exec(ref)?.[0];
				if (digest) map.set(digest, run.stack);
			}
		} catch {
			/* alter Eintrag ohne Digest-Daten */
		}
	}
	return map;
}

async function buildGroups(server: Server, kind: StackKind, raw: AgentLeftovers): Promise<LeftoverGroup[]> {
	store(server.id, kind, raw.owners);
	const history = await historyOwners(server.id, kind);
	const owned = await db.select().from(resourceOwners).where(and(eq(resourceOwners.serverId, server.id), eq(resourceOwners.stackKind, kind)));
	const remembered = (what: 'image' | 'volume', ref: string) =>
		owned.filter((o) => o.kind === what && o.ref === ref).map((o) => o.stack);
	const existing = new Set(
		(await db.select({ name: stacks.name }).from(stacks).where(and(eq(stacks.serverId, server.id), eq(stacks.kind, kind)))).map((s) => s.name)
	);

	const groups = new Map<string, LeftoverGroup>();
	const group = (names: string[], gone = false): LeftoverGroup => {
		const sorted = [...new Set(names)].sort();
		const key = JSON.stringify([sorted, gone]);
		if (!groups.has(key)) groups.set(key, { kind, stacks: sorted, gone, images: [], containers: [], volumes: [], folders: [] });
		return groups.get(key)!;
	};
	/** Gemerkte Namen: Der Stack kann inzwischen gelöscht sein */
	const byMemory = (names: string[]) => {
		const alive = names.filter((n) => existing.has(n));
		return alive.length ? group(alive) : group(names, names.length > 0);
	};

	for (const im of raw.images) {
		let names = remembered('image', im.id);
		if (!names.length) {
			const hit = [im.id, ...(im.digests ?? []).map((d) => d.split('@')[1])].map((d) => history.get(d)).find(Boolean);
			names = hit ? [hit] : im.stacks;
		}
		byMemory(names).images.push(im);
	}
	for (const c of raw.containers) group([c.stack]).containers.push(c);
	for (const v of raw.volumes) {
		if (v.stack) group([v.stack]).volumes.push(v);
		else if (v.project) group([v.project], true).volumes.push(v);
		else byMemory(remembered('volume', v.name)).volumes.push(v);
	}
	for (const f of raw.folders) group([f.stack]).folders.push(f);

	return [...groups.values()];
}

async function buildReport(server: Server, raw: ServerLeftovers): Promise<LeftoverReport> {
	const groups = await buildGroups(server, 'stack', raw);
	const problems: string[] = [];
	for (const pod of raw.pods ?? []) {
		if (pod.problem) problems.push(`Podman (${pod.scope === 'root' ? 'root' : 'rootless'}): ${pod.problem}`);
		else groups.push(...(await buildGroups(server, kindOfScope(pod.scope), pod)));
	}
	return {
		// Unbekannte Herkunft zuletzt, sonst alphabetisch
		groups: groups.sort((a, b) => Number(!a.stacks.length) - Number(!b.stacks.length) || a.stacks.join().localeCompare(b.stacks.join())),
		unchecked: raw.unchecked,
		problems
	};
}

// Das Messen belastet die Platte: ein Lauf je Server, Ergebnis gilt eine Stunde.
const cache = new Map<number, { at: number; report: Promise<LeftoverReport> }>();

export const forgetLeftovers = (serverId: number) => void cache.delete(serverId);

export function getLeftovers(server: Server, fresh = false): Promise<LeftoverReport> {
	const hit = cache.get(server.id);
	if (hit && !fresh && Date.now() - hit.at < KEEP_MS) return hit.report;
	const report = fetchLeftovers(server.baseUrl, decrypt(server.agentTokenEnc)).then((raw) => buildReport(server, raw));
	const entry = { at: Date.now(), report };
	cache.set(server.id, entry);
	// Fehler nicht merken — der nächste Aufruf versucht es neu
	report.catch(() => cache.get(server.id) === entry && cache.delete(server.id));
	return report;
}

export class UpdateRunning extends Error {}

export async function removeLeftovers(server: Server, what: LeftoverRequest): Promise<LeftoverResult> {
	// Ein laufendes Update braucht das alte Image für den Rollback
	if (updatingKeys().some((k) => k.startsWith(`${server.id}:`))) throw new UpdateRunning();
	const result = await deleteLeftovers(server.baseUrl, decrypt(server.agentTokenEnc), what);
	forgetLeftovers(server.id);
	const refs = [...(what.images ?? []), ...(what.volumes ?? [])];
	if (refs.length && !result.failed.length) {
		await db.delete(resourceOwners).where(and(eq(resourceOwners.serverId, server.id), eq(resourceOwners.stackKind, what.kind), inArray(resourceOwners.ref, refs)));
	}
	return result;
}

export const agentTooOld = (e: unknown) => e instanceof AgentError && e.status === 404;

/** Nach dem Löschen eines Stacks oder Pods: seine Volumes gleich mit. false = etwas blieb liegen. */
export async function removeVolumes(server: Server, kind: StackKind, volumes: string[]): Promise<boolean> {
	forgetLeftovers(server.id);
	if (!volumes.length) return true;
	return removeLeftovers(server, { kind, volumes }).then((r) => !r.failed.length, () => false);
}

/** Namen aus dem Löschformular; null bei Unsinn */
export function volumesFrom(form: FormData): string[] | null {
	try {
		const list: unknown = JSON.parse(String(form.get('volumes') ?? '[]'));
		return Array.isArray(list) && list.every((v) => typeof v === 'string') ? list : null;
	} catch {
		return null;
	}
}
