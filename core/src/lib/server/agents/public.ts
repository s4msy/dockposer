import type { servers } from '#lib/server/db/schema.ts';

/** Server-Zeile für den Browser: ohne die verschlüsselten Zugangsdaten. */
export function publicServer(server: typeof servers.$inferSelect) {
	const { agentTokenEnc: _token, gitRemoteEnc: _remote, ...rest } = server;
	return rest;
}
