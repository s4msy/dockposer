import type { RequestHandler } from './$types';
import { error } from '@sveltejs/kit';
import { beginRegistration, finishRegistration } from '#lib/server/webauthn.ts';
import { confirmPassword } from '#lib/server/auth.ts';
import { translator } from '#lib/i18n/index.ts';

// Zwei Schritte: { password } liefert die Challenge, { challengeId, response }
// schließt ab. Ohne Passwort gibt es keine Challenge — eine gekaperte Sitzung
// kann sich so keinen dauerhaften Zugang anlegen.
export const POST: RequestHandler = async ({ locals, request }) => {
	if (!locals.user) error(401, 'nicht angemeldet');
	const { password, challengeId, response, deviceName } = await request.json();
	if (!challengeId) {
		const problem = await confirmPassword(locals.user.id, String(password ?? ''));
		if (problem) error(400, translator(locals.locale)(problem));
		return Response.json(await beginRegistration(locals.user.id, locals.user.username));
	}
	const result = await finishRegistration(locals.user.id, challengeId, response, String(deviceName ?? ''));
	if (!result.ok) error(400, result.error ?? 'fehlgeschlagen');
	return Response.json({ ok: true });
};
