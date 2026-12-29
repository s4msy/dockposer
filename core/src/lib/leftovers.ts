// Reste je Stack und Pod: gemeinsame Typen und das Laden im Browser.
import type { StackKind } from './updates.ts';

export interface LeftImage {
	id: string;
	name?: string;
	tagged: boolean;
	digests?: string[];
	stacks: string[];
	bytes: number;
	created: number; // Unix-Sekunden
}
export interface LeftContainer {
	id: string;
	name: string;
	service: string;
	stack: string;
	state: string;
}
export interface LeftVolume {
	name: string;
	anonymous: boolean;
	stack?: string;
	project?: string;
	bytes: number | null;
	created?: string;
}
export interface LeftFolder {
	stack: string;
	name: string;
	bytes: number;
	partial: boolean;
}

export interface LeftoverGroup {
	/** Docker-Stack, rootless oder rootful Pod — jede Art hat eigene Images und Volumes */
	kind: StackKind;
	/** Leer = Herkunft unbekannt; mehrere, wenn sich Stacks ein altes Image teilen */
	stacks: string[];
	/** Den Stack gibt es nicht mehr */
	gone: boolean;
	images: LeftImage[];
	containers: LeftContainer[];
	volumes: LeftVolume[];
	folders: LeftFolder[];
}

export interface LeftoverReport {
	groups: LeftoverGroup[];
	/** Stacks, deren Compose-Datei sich nicht auswerten lässt */
	unchecked: string[];
	/** Bereiche, die gar nicht antworten, mit Grund */
	problems: string[];
}

export interface LeftoverRequest {
	kind: StackKind;
	images?: string[];
	containers?: string[];
	volumes?: string[];
}
export interface LeftoverResult {
	removed: number;
	bytes: number;
	failed: { name: string; error: string }[];
}

/** Was sich löschen lässt, in Bytes. Ordner zählen nicht mit. */
export const groupBytes = (g: LeftoverGroup) =>
	[...g.images, ...g.volumes].reduce((sum, x) => sum + (x.bytes ?? 0), 0);

/** Alte Images, die „überall löschen" mitnimmt: alles außer Images mit Tag und unbekannter Herkunft. */
export const bulkImages = (groups: LeftoverGroup[]) => groups.flatMap((g) => g.images.filter((i) => g.stacks.length > 0 || !i.tagged));

/** Dasselbe als Aufträge, einer je Art */
export function bulkRequests(groups: LeftoverGroup[]): LeftoverRequest[] {
	return [...new Set(groups.map((g) => g.kind))]
		.map((kind) => ({ kind, images: bulkImages(groups.filter((g) => g.kind === kind)).map((i) => i.id) }))
		.filter((r) => r.images.length > 0);
}

export const groupKey = (g: LeftoverGroup) => JSON.stringify([g.kind, g.stacks, g.gone]);

// Docker rechnet dezimal, wir bleiben dabei
export function formatBytes(bytes: number, locale: string): string {
	const [div, unit, digits] = bytes >= 1e9 ? [1e9, 'GB', 1] : bytes >= 1e6 ? [1e6, 'MB', 0] : [1e3, 'kB', 0];
	return `${(bytes / div).toLocaleString(locale, { maximumFractionDigits: digits })}\u00a0${unit}`;
}

/** Holt die Reste eines Servers. Das Messen kann dauern — dann fragt es nach. */
export async function loadLeftovers(serverId: number, signal: AbortSignal, fresh = false): Promise<LeftoverReport> {
	for (let first = true; ; first = false) {
		const res = await fetch(`/api/leftovers/${serverId}${fresh && first ? '?fresh=1' : ''}`, { signal });
		if (res.status === 202) {
			await new Promise((r) => setTimeout(r, 1500));
			signal.throwIfAborted();
			continue;
		}
		const body = await res.json();
		if (!res.ok) throw new Error(body.message ?? String(res.status));
		return body;
	}
}
