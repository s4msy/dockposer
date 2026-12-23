import type { Actions, PageServerLoad } from './$types';
import { fail } from '@sveltejs/kit';
import QRCode from 'qrcode';
import { db } from '#lib/server/db/index.ts';
import { sessions, users } from '#lib/server/db/schema.ts';
import { desc, eq, gt } from 'drizzle-orm';
import { requireUser } from '#lib/server/guards.ts';
import { confirmPassword, generateTotpSecret, hashPassword, revokeSessions, verifyTotp } from '#lib/server/auth.ts';
import { translator } from '#lib/i18n/index.ts';
import { deviceLabel } from '#lib/useragent.ts';
import { alertRules, pushSubscriptions, webauthnCredentials } from '#lib/server/db/schema.ts';
import { and } from 'drizzle-orm';

const LOCALE_OPTIONS = ['auto', 'de', 'en'];

// Anzeigereihenfolge der Alarm-Regeln: wichtigste zuerst
const ALERT_TYPE_ORDER = [
	'crash_loop',
	'container_exit',
	'unhealthy',
	'oom_kill',
	'update_rolled_back',
	'pull_failed',
	'update_success',
	'disk_space',
	'agent_offline'
] as const;

const THEMES = [
	'system',
	'dockposer-light',
	'dockposer-dark',
	'catppuccin-mocha',
	'catppuccin-latte',
	'nord',
	'dracula',
	'gruvbox-dark'
];

export const load: PageServerLoad = async ({ locals }) => {
	const user = requireUser(locals);
	const { vapidPublicKey } = await import('#lib/server/push/vapid.ts');
	const { pushHealth } = await import('#lib/server/push/dispatch.ts');
	const health = await pushHealth(user.id);
	const subs = await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, user.id));
	const ruleRows = await db.select().from(alertRules).where(eq(alertRules.scope, 'global'));
	const rules = ALERT_TYPE_ORDER.flatMap((type) => {
		const row = ruleRows.find((r) => r.type === type);
		return row ? [{ id: row.id, type: row.type, enabled: row.enabled }] : [];
	});
	const passkeys = await db
		.select({
			id: webauthnCredentials.id,
			deviceName: webauthnCredentials.deviceName,
			createdAt: webauthnCredentials.createdAt,
			lastUsedAt: webauthnCredentials.lastUsedAt
		})
		.from(webauthnCredentials)
		.where(eq(webauthnCredentials.userId, user.id));
	const sessionRows = await db
		.select({ id: sessions.id, userAgent: sessions.userAgent, ip: sessions.ip, createdAt: sessions.createdAt })
		.from(sessions)
		.where(and(eq(sessions.userId, user.id), gt(sessions.expiresAt, new Date())))
		.orderBy(desc(sessions.createdAt));
	return {
		username: user.username,
		sessions: sessionRows.map((s) => ({
			id: s.id,
			device: deviceLabel(s.userAgent),
			ip: s.ip,
			createdAt: s.createdAt,
			current: s.id === user.sessionId
		})),
		totpEnabled: user.totpEnabled,
		hideStoppedStacks: user.hideStoppedStacks,
		theme: user.theme,
		rules,
		localePref: user.locale,
		vapidPublicKey,
		webpushCount: subs.filter((s) => s.transport === 'webpush').length,
		// Jedes Gerät/jeder Browser einzeln — auch Anmeldungen unter einer alten
		// Adresse, die sich von dort aus nicht mehr abmelden lassen.
		receivers: subs
			.filter((s) => s.transport === 'webpush' && s.endpoint)
			.map((s) => ({
				id: s.id,
				endpoint: s.endpoint!,
				service: (() => {
					try {
						return new URL(s.endpoint!).host;
					} catch {
						return '?';
					}
				})(),
				createdAt: s.createdAt,
				lastSuccessAt: s.lastSuccessAt,
				lastError: s.lastErrorAt && (!s.lastSuccessAt || s.lastErrorAt > s.lastSuccessAt) ? s.lastError : null
			})),
		ntfyTopic: subs.find((s) => s.transport === 'ntfy')?.ntfyTopic ?? '',
		pushHealth: health,
		passkeys
	};
};

export const actions: Actions = {
	// Schritt 1: Secret erzeugen (enabled bleibt false bis zur Bestätigung)
	totpStart: async ({ locals }) => {
		const user = requireUser(locals);
		// Aktives TOTP ersetzt man nur über „deaktivieren" (mit Passwort) — sonst
		// ließe sich der zweite Faktor hier ohne Passwort abschalten.
		if (user.totpEnabled) {
			return fail(400, { totpError: translator(locals.locale)('settings.totpConfirmPassword') });
		}
		const { encrypted, otpauthUrl } = generateTotpSecret(user.username);
		await db.update(users).set({ totpSecret: encrypted, totpEnabled: false }).where(eq(users.id, user.id));
		const qrDataUrl = await QRCode.toDataURL(otpauthUrl, { width: 240, margin: 1 });
		return { qrDataUrl, otpauthUrl };
	},
	// Schritt 2: Code prüfen → aktivieren
	totpConfirm: async ({ locals, request }) => {
		const user = requireUser(locals);
		const code = String((await request.formData()).get('code') ?? '');
		const [row] = await db.select().from(users).where(eq(users.id, user.id));
		if (!row?.totpSecret) return fail(400, { totpError: translator(locals.locale)('settings.totpNoSecret') });
		if (!verifyTotp(row.totpSecret, code)) return fail(400, { totpError: translator(locals.locale)('settings.totpInvalidCode') });
		await db.update(users).set({ totpEnabled: true }).where(eq(users.id, user.id));
		return { totpDone: true };
	},

	// Neues Passwort beendet alle anderen Sitzungen — wer es ändert, weil jemand
	// Zugriff hatte, erwartet genau das.
	changePassword: async ({ locals, request }) => {
		const user = requireUser(locals);
		const t = translator(locals.locale);
		const form = await request.formData();
		const next = String(form.get('newPassword') ?? '');
		if (next.length < 12) return fail(400, { passwordError: t('setup.passwordShort') });
		const problem = await confirmPassword(user.id, String(form.get('password') ?? ''));
		if (problem) return fail(400, { passwordError: t(problem) });
		await db.update(users).set({ passwordHash: await hashPassword(next) }).where(eq(users.id, user.id));
		await revokeSessions(user.id, { except: user.sessionId });
		return { passwordChanged: true };
	},

	revokeSession: async ({ locals, request }) => {
		const user = requireUser(locals);
		await revokeSessions(user.id, { only: Number((await request.formData()).get('id')) });
		return { sessionsRevoked: true };
	},

	revokeOthers: async ({ locals }) => {
		const user = requireUser(locals);
		await revokeSessions(user.id, { except: user.sessionId });
		return { sessionsRevoked: true };
	},

	toggleRule: async ({ locals, request }) => {
		requireUser(locals);
		const id = Number((await request.formData()).get('id'));
		const [row] = await db.select().from(alertRules).where(eq(alertRules.id, id));
		if (!row) return fail(404, { error: translator(locals.locale)('reg.notFound') });
		await db.update(alertRules).set({ enabled: !row.enabled }).where(eq(alertRules.id, id));
		return { ruleToggled: id };
	},

	setLocale: async ({ locals, request }) => {
		const user = requireUser(locals);
		const locale = String((await request.formData()).get('locale') ?? '');
		if (!LOCALE_OPTIONS.includes(locale)) return fail(400, { error: translator(locals.locale)('reg.unknownLocale') });
		await db.update(users).set({ locale }).where(eq(users.id, user.id));
		return { localeSaved: locale };
	},

	setTheme: async ({ locals, request }) => {
		const user = requireUser(locals);
		const theme = String((await request.formData()).get('theme') ?? '');
		if (!THEMES.includes(theme)) return fail(400, { error: translator(locals.locale)('reg.unknownTheme') });
		await db.update(users).set({ theme }).where(eq(users.id, user.id));
		return { themeSaved: theme };
	},

	// Anzeige-Einstellung: Stacks ohne laufende Container ausblenden
	toggleHideStopped: async ({ locals }) => {
		const user = requireUser(locals);
		const [row] = await db
			.select({ hideStoppedStacks: users.hideStoppedStacks })
			.from(users)
			.where(eq(users.id, user.id));
		await db
			.update(users)
			.set({ hideStoppedStacks: !row?.hideStoppedStacks })
			.where(eq(users.id, user.id));
		return { displaySaved: true };
	},

	removePasskey: async ({ locals, request }) => {
		const user = requireUser(locals);
		const form = await request.formData();
		const id = Number(form.get('id'));
		const problem = await confirmPassword(user.id, String(form.get('password') ?? ''));
		if (problem) return fail(400, { passkeyError: translator(locals.locale)(problem) });
		await db.delete(webauthnCredentials).where(and(
			eq(webauthnCredentials.id, id),
			eq(webauthnCredentials.userId, user.id)
		));
		return { passkeyRemoved: true };
	},

	// ntfy-Fallback: eine Topic-URL pro User
	testPush: async ({ locals }) => {
		const user = requireUser(locals);
		const { sendTestPush } = await import('#lib/server/push/dispatch.ts');
		const { sent, errors } = await sendTestPush(user.id);
		if (!sent) return fail(502, { testError: errors[0] ?? 'no-recipients' });
		return { testSent: sent };
	},

	removeReceiver: async ({ locals, request }) => {
		const user = requireUser(locals);
		const id = Number((await request.formData()).get('id'));
		await db
			.delete(pushSubscriptions)
			.where(and(eq(pushSubscriptions.id, id), eq(pushSubscriptions.userId, user.id)));
		return { receiverRemoved: true };
	},

	saveNtfy: async ({ locals, request }) => {
		const user = requireUser(locals);
		const topic = String((await request.formData()).get('ntfyTopic') ?? '').trim();
		// Erst prüfen, dann ersetzen — ein Tippfehler darf den alten Empfänger nicht löschen
		if (topic && !/^https:\/\/.+\/.+/.test(topic)) {
			return fail(400, { ntfyError: translator(locals.locale)('settings.ntfyInvalid') });
		}
		await db.delete(pushSubscriptions).where(and(
			eq(pushSubscriptions.userId, user.id),
			eq(pushSubscriptions.transport, 'ntfy')
		));
		if (topic) {
			await db.insert(pushSubscriptions).values({ userId: user.id, transport: 'ntfy', ntfyTopic: topic });
		}
		return { ntfySaved: true };
	},

	// Deaktivieren nur mit Passwort
	totpDisable: async ({ locals, request }) => {
		const user = requireUser(locals);
		const password = String((await request.formData()).get('password') ?? '');
		const problem = await confirmPassword(user.id, password);
		if (problem) return fail(400, { totpError: translator(locals.locale)(problem) });
		await db.update(users).set({ totpEnabled: false, totpSecret: null }).where(eq(users.id, user.id));
		return { totpDisabled: true };
	}
};
