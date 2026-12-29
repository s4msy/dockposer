import type { translator } from '#lib/i18n/index.ts';
import { formatBytes, type LeftoverGroup, type LeftoverRequest, type LeftoverResult } from '#lib/leftovers.ts';

type T = ReturnType<typeof translator>;

/** „3 alte Images, 1 Volume" */
export function summarize(groups: LeftoverGroup[], t: T): string {
	const count = (kind: 'images' | 'containers' | 'volumes' | 'folders') => groups.reduce((n, g) => n + g[kind].length, 0);
	return (
		[
			[count('images'), 'left.image1', 'left.imageN'],
			[count('containers'), 'left.container1', 'left.containerN'],
			[count('volumes'), 'left.volume1', 'left.volumeN'],
			[count('folders'), 'left.folder1', 'left.folderN']
		] as const
	)
		.filter(([n]) => n > 0)
		.map(([n, one, many]) => t(n === 1 ? one : many, { count: n }))
		.join(', ');
}

/** Löscht und liefert den Satz für die Anzeige. */
export async function removeLeftovers(serverId: number, requests: LeftoverRequest[], t: T, locale: string): Promise<string> {
	const sum: LeftoverResult = { removed: 0, bytes: 0, failed: [] };
	let problem = '';
	for (const what of requests) {
		try {
			const res = await fetch(`/api/leftovers/${serverId}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(what)
			});
			const body = await res.json();
			if (!res.ok) {
				problem = body.message ?? String(res.status);
				break;
			}
			sum.removed += body.removed;
			sum.bytes += body.bytes;
			sum.failed.push(...body.failed);
		} catch (e) {
			problem = String(e);
			break;
		}
	}
	return [
		sum.removed ? t('left.removed', { count: sum.removed }) + (sum.bytes ? ` ${t('left.freed', { size: formatBytes(sum.bytes, locale) })}` : '') : '',
		...sum.failed.map((f) => t('left.failed', { name: f.name.slice(0, 80), error: f.error })),
		problem
	]
		.filter(Boolean)
		.join(' ');
}
