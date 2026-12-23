import type { Actions, PageServerLoad } from './$types';
import { fail, redirect } from '@sveltejs/kit';
import { db } from '#lib/server/db/index.ts';
import { users } from '#lib/server/db/schema.ts';
import { createSession, hashPassword } from '#lib/server/auth.ts';
import { translator } from '#lib/i18n/index.ts';

// Nur erreichbar, solange kein User existiert — danach 404-artig weg.
async function noUsersYet() {
	const [anyUser] = await db.select({ id: users.id }).from(users).limit(1);
	return !anyUser;
}

export const load: PageServerLoad = async () => {
	if (!(await noUsersYet())) redirect(303, '/login');
	return {};
};

export const actions: Actions = {
	default: async ({ request, cookies, getClientAddress, locals }) => {
		const t = translator(locals.locale);
		if (!(await noUsersYet())) redirect(303, '/login');
		const form = await request.formData();
		const username = String(form.get('username') ?? '').trim();
		const password = String(form.get('password') ?? '');
		if (username.length < 2) return fail(400, { error: t('setup.usernameShort') });
		if (password.length < 12) return fail(400, { error: t('setup.passwordShort') });

		// Prüfen und Anlegen in einem Schritt: Das Hashen davor dauert, zwei
		// gleichzeitige Anfragen ergäben sonst zwei Konten.
		const passwordHash = await hashPassword(password);
		const user = db.transaction((tx) =>
			tx.select({ id: users.id }).from(users).limit(1).get()
				? undefined
				: tx.insert(users).values({ username, passwordHash }).returning().get()
		);
		if (!user) redirect(303, '/login');
		await createSession(cookies, user.id, {
			userAgent: request.headers.get('user-agent') ?? undefined,
			ip: getClientAddress()
		});
		redirect(303, '/'); // TOTP-Einrichtung folgt unter /settings (M1, nächster Patch)
	}
};
