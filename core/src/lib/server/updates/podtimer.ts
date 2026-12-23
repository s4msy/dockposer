import { db } from '#lib/server/db/index.ts';
import { stacks } from '#lib/server/db/schema.ts';
import { and, eq } from 'drizzle-orm';
import type { StackKind } from '#lib/updates.ts';

/**
 * Bei Pods entscheidet allein Podmans Timer, ob automatisch aktualisiert wird —
 * einer für alle Pods eines Bereichs. In der Datenbank steht nur eine Kopie
 * davon, damit die Übersicht den tatsächlichen Zustand zeigt und nicht eine
 * Policy, die bei Pods nichts bewirkt.
 */
export async function mirrorPodTimer(serverId: number, kind: StackKind, enabled: boolean) {
	await db
		.update(stacks)
		.set({ updatePolicy: enabled ? 'auto' : 'manual' })
		.where(and(eq(stacks.serverId, serverId), eq(stacks.kind, kind)));
}
