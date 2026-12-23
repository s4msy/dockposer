// Welche Updates laufen gerade? Nur im Speicher: Startet der Core neu, ist auch
// sein Mitschnitt des Laufs weg.
import type { StackKind } from '#lib/updates.ts';
import { updateKey } from '#lib/updating.ts';

const running = new Map<string, symbol>();

/** Merkt sich den Lauf bis zum Aufruf der zurückgegebenen Funktion. */
export function markUpdating(serverId: number, kind: StackKind, name: string): () => void {
	const key = updateKey(serverId, kind, name);
	const own = Symbol();
	running.set(key, own);
	return () => {
		if (running.get(key) === own) running.delete(key);
	};
}

export const isUpdating = (serverId: number, kind: StackKind, name: string) => running.has(updateKey(serverId, kind, name));
export const updatingKeys = () => [...running.keys()];
