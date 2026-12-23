/** So heißt ein laufendes Update in /api/updating. */
export const updateKey = (serverId: number, kind: string, name: string) => `${serverId}:${kind}:${name}`;

/**
 * Ruft `changed` auf, sobald eines der bekannten Updates fertig ist oder ein
 * neues dazukommt. Fragt nur, solange etwas läuft und die Seite sichtbar ist.
 */
export function watchUpdating(known: string[], changed: () => unknown): (() => void) | undefined {
	if (!known.length) return;
	let before: string | null = null;
	const timer = setInterval(async () => {
		if (document.hidden) return;
		try {
			const res = await fetch('/api/updating');
			if (!res.ok) return;
			const keys: string[] = await res.json();
			const now = keys.sort().join('\n');
			if ((before !== null && now !== before) || known.some((k) => !keys.includes(k))) changed();
			before = now;
		} catch {
			/* Netz kurz weg — nächster Versuch */
		}
	}, 4000);
	return () => clearInterval(timer);
}
