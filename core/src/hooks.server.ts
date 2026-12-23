import type { Handle, ServerInit } from '@sveltejs/kit/hooks';
import { building } from '$app/env';
import { validateSession } from '#lib/server/auth.ts';
import { isLocale, localeFromHeader } from '#lib/i18n/index.ts';

export const init: ServerInit = async () => {
	if (building) return;
	// Lieber gar nicht starten als mit einer Fehlerseite, die nichts erklärt
	if (!process.env.SESSION_SECRET) throw new Error('SESSION_SECRET fehlt — mit `openssl rand -hex 32` erzeugen');
	if (!/^[0-9a-f]{64}$/i.test(process.env.ENCRYPTION_KEY ?? '')) {
		throw new Error('ENCRYPTION_KEY fehlt oder ist nicht 64 Hex-Zeichen lang — mit `openssl rand -hex 32` erzeugen');
	}
	if (process.env.SESSION_SECRET.length < 32) {
		console.warn('[start] SESSION_SECRET ist kurz — besser mit `openssl rand -hex 32` neu erzeugen');
	}
	// HMR-/Doppelstart-Schutz im Dev-Modus
	const g = globalThis as typeof globalThis & { __dockposerAlertsStarted?: boolean };
	if (g.__dockposerAlertsStarted) return;
	g.__dockposerAlertsStarted = true;
	const { startAlertSystem } = await import('#lib/server/alerts/listener.ts');
	startAlertSystem().catch((e) => console.error('[alerts] Start fehlgeschlagen:', e));
	const { startUpdateSystem } = await import('#lib/server/updates/scheduler.ts');
	startUpdateSystem();
};

// Farben je Theme fürs <meta name="theme-color"> (Statusleiste der PWA)
const META_COLORS: Record<string, string> = {
	'dockposer-light': '#faf6f1',
	'dockposer-dark': '#1a1614',
	'catppuccin-mocha': '#1e1e2e',
	'catppuccin-latte': '#eff1f5',
	nord: '#2e3440',
	dracula: '#282a36',
	'gruvbox-dark': '#282828',
	system: '#1a1614'
};

export const handle: Handle = async ({ event, resolve }) => {
	event.locals.user = await validateSession(event.cookies);
	// Sprache: Benutzereinstellung, sonst Accept-Language des Browsers
	const pref = event.locals.user?.locale ?? 'auto';
	event.locals.locale =
		pref !== 'auto' && isLocale(pref) ? pref : localeFromHeader(event.request.headers.get('accept-language'));

	const theme = event.locals.user?.theme ?? 'system';
	// Theme serverseitig ins HTML schreiben — sonst blitzt beim Laden die
	// Standardpalette auf, bevor die Einstellung greift.
	const response = await resolve(event, {
		transformPageChunk: ({ html }) =>
			html
				.replace('%dockposer.theme%', theme)
				.replace('%dockposer.lang%', event.locals.locale)
				.replace('%dockposer.metatheme%', META_COLORS[theme] ?? '#1a1614')
	});
	// Kein Einbetten in fremde Seiten (Clickjacking); die CSP steht in vite.config.ts
	response.headers.set('X-Frame-Options', 'DENY');
	response.headers.set('X-Content-Type-Options', 'nosniff');
	response.headers.set('Referrer-Policy', 'same-origin');
	return response;
};
