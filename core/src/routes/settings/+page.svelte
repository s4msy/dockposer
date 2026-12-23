<script lang="ts">
	import type { ActionData, PageData } from './$types';
	import { refreshAll } from '$app/navigation';
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import { refreshAll as reload } from '$app/navigation';
	import { translator, LOCALE_LABELS, LOCALES } from '#lib/i18n/index.ts';
	let { data, form }: { data: PageData; form: ActionData } = $props();
	const tr = $derived(translator(page.data.locale ?? 'en'));

	$effect(() => {
		if (form?.totpDone || form?.totpDisabled || form?.displaySaved) refreshAll();
	});

	let pushState = $state<'unknown' | 'unsupported' | 'off' | 'on' | 'busy'>('unknown');
	// Endpoint dieses Browsers — um ihn in der Empfängerliste zu markieren
	let myEndpoint = $state<string | null>(null);
	let pushError = $state('');

	function b64ToUint8(base64: string): BufferSource {
		const pad = '='.repeat((4 - (base64.length % 4)) % 4);
		const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
		return Uint8Array.from(raw, (c) => c.charCodeAt(0));
	}

	$effect(() => {
		(async () => {
			if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
				pushState = 'unsupported';
				return;
			}
			const reg = await navigator.serviceWorker.ready;
			const current = await reg.pushManager.getSubscription();
			myEndpoint = current?.endpoint ?? null;
			pushState = current ? 'on' : 'off';
		})();
	});

	async function enablePush() {
		pushState = 'busy';
		pushError = '';
		try {
			if ((await Notification.requestPermission()) !== 'granted') {
				pushError = tr('settings.pushDenied');
				pushState = 'off';
				return;
			}
			const reg = await navigator.serviceWorker.ready;
			const sub = await reg.pushManager.subscribe({
				userVisibleOnly: true,
				applicationServerKey: b64ToUint8(data.vapidPublicKey)
			});
			const res = await fetch('/api/push/subscribe', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(sub.toJSON())
			});
			if (!res.ok) throw new Error(`Server: ${res.status}`);
			pushState = 'on';
			await refreshAll();
		} catch (e) {
			pushError = tr('settings.pushFailed', { error: String(e) });
			pushState = 'off';
		}
	}

	// Theme sofort anwenden — das <html data-theme> wird sonst erst beim
	// nächsten vollen Seitenladen serverseitig neu gesetzt.
	const THEMES = [
		{ id: 'system', label: 'System', colors: ['#faf6f1', '#b0532c', '#1a1614'], hint: true },
		{ id: 'dockposer-light', label: 'Dockposer hell', colors: ['#faf6f1', '#b0532c', '#2b2320'] },
		{ id: 'dockposer-dark', label: 'Dockposer dunkel', colors: ['#1a1614', '#e07a4a', '#f0e9e2'] },
		{ id: 'catppuccin-mocha', label: 'Catppuccin Mocha', colors: ['#1e1e2e', '#cba6f7', '#cdd6f4'] },
		{ id: 'catppuccin-latte', label: 'Catppuccin Latte', colors: ['#eff1f5', '#8839ef', '#4c4f69'] },
		{ id: 'nord', label: 'Nord', colors: ['#2e3440', '#91c5d4', '#eceff4'] },
		{ id: 'dracula', label: 'Dracula', colors: ['#282a36', '#c29bf9', '#f8f8f2'] },
		{ id: 'gruvbox-dark', label: 'Gruvbox Dark', colors: ['#282828', '#fe933b', '#ebdbb2'] }
	];
	function applyTheme(id: string) {
		document.documentElement.dataset.theme = id;
	}

	let passkeyError = $state('');
	let passkeyBusy = $state(false);
	let passkeyPassword = $state('');

	// Install-Prompt (Chromium): beforeinstallprompt abfangen, Button anbieten
	let installEvent = $state<Event & { prompt: () => Promise<void> } | null>(null);
	$effect(() => {
		const handler = (e: Event) => {
			e.preventDefault();
			installEvent = e as Event & { prompt: () => Promise<void> };
		};
		window.addEventListener('beforeinstallprompt', handler);
		return () => window.removeEventListener('beforeinstallprompt', handler);
	});
	async function installApp() {
		await installEvent?.prompt();
		installEvent = null;
	}

	async function addPasskey() {
		passkeyBusy = true;
		passkeyError = '';
		try {
			const { startRegistration } = await import('@simplewebauthn/browser');
			const begin = await fetch('/api/webauthn/register', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
				body: JSON.stringify({ password: passkeyPassword })
			});
			if (!begin.ok) {
				passkeyError = (await begin.json()).message;
				return;
			}
			const { challengeId, options } = await begin.json();
			const response = await startRegistration({ optionsJSON: options });
			const deviceName = prompt(tr('settings.passkeyPrompt')) ?? '';
			const res = await fetch('/api/webauthn/register', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ challengeId, response, deviceName })
			});
			if (!res.ok) throw new Error(await res.text());
			passkeyPassword = '';
			await refreshAll();
		} catch (e) {
			if (!String(e).includes('NotAllowedError')) passkeyError = tr('settings.passkeyFailed', { error: String(e) });
		} finally {
			passkeyBusy = false;
		}
	}

	async function disablePush() {
		pushState = 'busy';
		const reg = await navigator.serviceWorker.ready;
		const sub = await reg.pushManager.getSubscription();
		if (sub) {
			await fetch('/api/push/subscribe', {
				method: 'DELETE',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ endpoint: sub.endpoint })
			});
			await sub.unsubscribe();
		}
		pushState = 'off';
		await refreshAll();
	}
</script>

<h1>{tr('settings.title')}</h1>

<div class="card">
	<strong>{tr('settings.account')}</strong>
	<p>{tr('settings.loggedInAs', { name: data.username })}</p>
	<form method="POST" action="/logout"><button>{tr('settings.logout')}</button></form>

	<details style="margin-top: var(--space-3);" open={!!form?.passwordError}>
		<summary>{tr('settings.changePassword')}</summary>
		{#if form?.passwordError}<div class="alert-error" role="alert">{form.passwordError}</div>{/if}
		<form method="POST" action="?/changePassword" {@attach enhance()} style="margin-top: var(--space-2);">
			<input type="text" name="username" value={data.username} autocomplete="username" hidden />
			<label for="pw-current">{tr('settings.currentPassword')}</label>
			<input id="pw-current" name="password" type="password" autocomplete="current-password" required />
			<label for="pw-new">{tr('settings.newPassword')}</label>
			<input id="pw-new" name="newPassword" type="password" autocomplete="new-password" minlength="12" required />
			<button>{tr('settings.changePasswordBtn')}</button>
		</form>
	</details>
	{#if form?.passwordChanged}<p role="status" style="color: var(--color-ok);">{tr('settings.passwordChanged')}</p>{/if}
</div>

<div class="card">
	<strong>{tr('settings.sessions')}</strong>
	<ul style="list-style: none; padding: 0; margin: var(--space-2) 0 0;">
		{#each data.sessions as s (s.id)}
			<li style="display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) 0; border-top: 1px solid var(--color-border);">
				<span style="flex: 1; min-width: 0;">
					{s.device}
					<small style="display: block; color: var(--color-text-dim);">
						{tr('settings.sessionSince', { date: new Date(s.createdAt).toLocaleString(page.data.locale ?? 'en', { dateStyle: 'medium', timeStyle: 'short' }) })}{s.ip ? ` · ${s.ip}` : ''}
					</small>
				</span>
				{#if s.current}
					<small style="color: var(--color-ok);">{tr('settings.sessionCurrent')}</small>
				{:else}
					<form method="POST" action="?/revokeSession" {@attach enhance()}>
						<input type="hidden" name="id" value={s.id} />
						<button style="width: auto; background: transparent; color: var(--color-crit); border: 1px solid var(--color-crit);">{tr('settings.logout')}</button>
					</form>
				{/if}
			</li>
		{/each}
	</ul>
	{#if data.sessions.length > 1}
		<form method="POST" action="?/revokeOthers" {@attach enhance()} style="margin-top: var(--space-2);">
			<button style="background: transparent; color: var(--color-crit); border: 1px solid var(--color-crit);">{tr('settings.revokeOthers')}</button>
		</form>
	{/if}
</div>

<div class="card">
	<strong>{tr('settings.totp')}</strong>

	{#if form?.totpError}
		<div class="alert-error" role="alert">{form.totpError}</div>
	{/if}

	{#if data.totpEnabled}
		<p>✓ {tr('settings.totpActive')}</p>
		<form method="POST" action="?/totpDisable">
			<label for="pw-disable">{tr('settings.totpConfirmPassword')}</label>
			<input id="pw-disable" name="password" type="password" autocomplete="current-password" required />
			<button>{tr('settings.totpDisable')}</button>
		</form>
	{:else if form?.qrDataUrl}
		<p>{tr('settings.totpScan')}</p>
		<img src={form.qrDataUrl} alt="TOTP QR-Code" style="border-radius: var(--radius);" />
		<details style="margin: var(--space-2) 0;">
			<summary>{tr('settings.totpManual')}</summary>
			<code style="word-break: break-all;">{form.otpauthUrl}</code>
		</details>
		<form method="POST" action="?/totpConfirm">
			<label for="totp-code">{tr('settings.totpCode')}</label>
			<input id="totp-code" name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="000000" required />
			<button>{tr('settings.totpConfirm')}</button>
		</form>
	{:else}
		<p>{tr('settings.totpIntro')}</p>
		<form method="POST" action="?/totpStart"><button>{tr('settings.totpSetup')}</button></form>
	{/if}
</div>

{#if installEvent}
	<div class="card">
		<strong>{tr('settings.install')}</strong>
		<p style="color: var(--color-text-dim);">{tr('settings.installHint')}</p>
		<button onclick={installApp}>{tr('settings.installBtn')}</button>
	</div>
{/if}

<div class="card">
	<strong>{tr('settings.language')}</strong>
	<div style="display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-2);">
		{#each [{ id: 'auto', label: tr('settings.languageAuto') }, ...LOCALES.map((l) => ({ id: l, label: LOCALE_LABELS[l] }))] as opt (opt.id)}
			<form method="POST" action="?/setLocale" {@attach enhance(() => async ({ update }) => {
				await update({ reset: false });
				await reload();
			})} style="width: auto;">
				<input type="hidden" name="locale" value={opt.id} />
				<button
					style="width: auto; background: transparent; color: var(--color-text);
						border: 2px solid {data.localePref === opt.id ? 'var(--color-primary)' : 'var(--color-control)'};
						font-weight: {data.localePref === opt.id ? '700' : '400'};"
				>{opt.label}</button>
			</form>
		{/each}
	</div>
</div>

<div class="card">
	<strong>{tr('settings.appearance')}</strong>
	<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: var(--space-2); margin-top: var(--space-2);">
		{#each THEMES as t (t.id)}
			<form method="POST" action="?/setTheme" {@attach enhance(() => {
				applyTheme(t.id);
				return async ({ update }) => update({ reset: false });
			})}>
				<input type="hidden" name="theme" value={t.id} />
				<button
					style="width: 100%; max-width: none; display: flex; align-items: center; gap: var(--space-2);
						background: transparent; border: 2px solid {data.theme === t.id ? 'var(--color-primary)' : 'var(--color-control)'};
						color: var(--color-text); font-weight: {data.theme === t.id ? '700' : '400'};"
				>
					<span style="display: inline-flex; border-radius: 4px; overflow: hidden; border: 1px solid var(--color-border); flex-shrink: 0;">
						{#each t.colors as c}<span style="width: 12px; height: 18px; background: {c};"></span>{/each}
					</span>
					<span style="font-size: 0.85rem; text-align: left;">
						{t.label}
						{#if t.hint}<small style="display: block; color: var(--color-text-dim); font-weight: 400;">{tr('settings.themeSystemHint')}</small>{/if}
					</span>
				</button>
			</form>
		{/each}
	</div>
</div>

<div class="card">
	<strong>{tr('settings.alertRules')}</strong>
	<p style="color: var(--color-text-dim); margin: var(--space-1) 0 var(--space-2);">{tr('settings.alertRulesHint')}</p>
	{#each data.rules as rule (rule.id)}
		<form method="POST" action="?/toggleRule" {@attach enhance()} style="display: flex; align-items: center; gap: var(--space-2); border-top: 1px solid var(--color-border); padding: var(--space-2) 0;">
			<input type="hidden" name="id" value={rule.id} />
			<span style="flex: 1;">{tr(`alertType.${rule.type}` as never)}</span>
			<button
				aria-pressed={rule.enabled}
				style="width: auto; min-height: 36px; padding: var(--space-1) var(--space-3); background: transparent;
					border: 1px solid currentColor; color: {rule.enabled ? 'var(--color-ok)' : 'var(--color-text-dim)'};"
			>{rule.enabled ? '✓ ' + tr('common.on') : tr('common.off')}</button>
		</form>
	{/each}
</div>

<div class="card">
	<strong>{tr('settings.display')}</strong>
	<form method="POST" action="?/toggleHideStopped" {@attach enhance()} style="margin-top: var(--space-2);">
		<button
			style="background: transparent; border: 1px solid currentColor; color: {data.hideStoppedStacks
				? 'var(--color-ok)'
				: 'var(--color-text-dim)'};"
		>
			{data.hideStoppedStacks ? tr('settings.hideStoppedOn') : tr('settings.hideStoppedOff')}
		</button>
	</form>
	<small style="color: var(--color-text-dim); display: block; margin-top: var(--space-2);">
		{tr('settings.hideStoppedHint')}
	</small>
</div>

<div class="card">
	<strong>{tr('settings.passkeys')}</strong>
	<p style="color: var(--color-text-dim);">{tr('settings.passkeysHint')}</p>
	{#if passkeyError || form?.passkeyError}<div class="alert-error" role="alert">{passkeyError || form?.passkeyError}</div>{/if}

	{#if data.passkeys.length > 0}
		<ul style="list-style: none; padding: 0; margin: 0 0 var(--space-2);">
			{#each data.passkeys as pk (pk.id)}
				<li style="display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) 0; border-top: 1px solid var(--color-border);">
					<span style="flex: 1;">
						{pk.deviceName}
						<small style="color: var(--color-text-dim); display: block;">
							{tr('settings.passkeyCreated', { date: new Date(pk.createdAt).toLocaleDateString(page.data.locale ?? 'en') })}{pk.lastUsedAt
								? ' · ' + tr('settings.passkeyLastUsed', { date: new Date(pk.lastUsedAt).toLocaleDateString(page.data.locale ?? 'en') })
								: ''}
						</small>
					</span>
					<form method="POST" action="?/removePasskey" {@attach enhance(() => {
						passkeyError = '';
						return async ({ result, update }) => {
							if (result.type === 'success') passkeyPassword = '';
							await update({ reset: false });
						};
					})}>
						<input type="hidden" name="id" value={pk.id} />
						<input type="hidden" name="password" value={passkeyPassword} />
						<button disabled={!passkeyPassword} style="width: auto; min-height: 36px; padding: var(--space-1) var(--space-3); background: transparent; color: var(--color-crit); border: 1px solid var(--color-crit);">{tr('common.remove')}</button>
					</form>
				</li>
			{/each}
		</ul>
	{/if}
	<label for="pw-passkey">{tr('settings.passkeyPassword')}</label>
	<input id="pw-passkey" type="password" autocomplete="current-password" bind:value={passkeyPassword} />
	<button onclick={addPasskey} disabled={passkeyBusy || !passkeyPassword}>{tr('settings.passkeyAdd')}</button>
</div>

<div class="card">
	<strong>{tr('settings.push')}</strong>
	<p style="color: var(--color-text-dim);">{tr('settings.pushHint')}</p>

	{#if pushError}<div class="alert-error" role="alert">{pushError}</div>{/if}

	{#if pushState === 'unsupported'}
		<p>{tr('settings.pushUnsupported')}</p>
	{:else if pushState === 'on'}
		<p>✓ {data.webpushCount > 1 ? tr('settings.pushActiveMulti', { count: data.webpushCount }) : tr('settings.pushActive')}</p>
		<button onclick={disablePush} style="background: transparent; color: var(--color-crit); border: 1px solid var(--color-crit);">{tr('settings.pushDisable')}</button>
	{:else}
		<button onclick={enablePush} disabled={pushState !== 'off'}>{tr('settings.pushEnable')}</button>
	{/if}

	{#if data.receivers.length > 0}
		<ul style="list-style: none; padding: 0; margin: var(--space-3) 0 0;">
			{#each data.receivers as r (r.id)}
				<li style="padding: var(--space-2) 0; border-top: 1px solid var(--color-border); display: flex; gap: var(--space-2); align-items: center;">
					<span style="flex: 1; min-width: 0;">
						{r.endpoint === myEndpoint ? tr('settings.receiverThis') : tr('settings.receiverOther')}
						<small style="display: block; color: var(--color-text-dim); overflow-wrap: anywhere;">
							{tr('settings.receiverSince', { date: new Date(r.createdAt).toLocaleDateString(page.data.locale ?? 'en') })} · {r.service}
						</small>
						{#if r.lastError}<small style="display: block; color: var(--color-crit);">{r.lastError}</small>{/if}
					</span>
					<form method="POST" action="?/removeReceiver" {@attach enhance()}>
						<input type="hidden" name="id" value={r.id} />
						<button style="width: auto; min-height: 36px; padding: var(--space-1) var(--space-3); background: transparent; color: var(--color-crit); border: 1px solid var(--color-crit);">{tr('common.remove')}</button>
					</form>
				</li>
			{/each}
		</ul>
	{/if}

	{#if data.pushHealth.total > 0}
		<div style="margin-top: var(--space-3); border-top: 1px solid var(--color-border); padding-top: var(--space-3);">
			{#if data.pushHealth.failing > 0}
				<p style="color: var(--color-crit);" role="alert">
					{tr('settings.pushFailingCount', { count: data.pushHealth.failing })}
					{#if data.pushHealth.lastError}<br /><small>{data.pushHealth.lastError}</small>{/if}
				</p>
			{:else if data.pushHealth.lastSuccessAt}
				<small style="color: var(--color-text-dim);">
					{tr('settings.pushLastSuccess', {
						date: new Date(data.pushHealth.lastSuccessAt).toLocaleString(page.data.locale ?? 'en')
					})}
				</small>
			{:else}
				<small style="color: var(--color-text-dim);">{tr('settings.pushNeverSent')}</small>
			{/if}

			{#if form?.testError}
				<div class="alert-error" role="alert">{tr('settings.pushTestFailed', { error: form.testError })}</div>
			{/if}
			{#if form?.testSent}
				<p role="status" style="color: var(--color-ok);">{tr('settings.pushTestSent', { count: form.testSent })}</p>
			{/if}
			<form method="POST" action="?/testPush" {@attach enhance()} style="margin-top: var(--space-2);">
				<button style="background: transparent; color: var(--color-text); border: 1px solid var(--color-control);">
					{tr('settings.pushTest')}
				</button>
			</form>
			{#if data.pushHealth.heartbeatDays > 0}
				<small style="color: var(--color-text-dim); display: block; margin-top: var(--space-2);">
					{tr('settings.pushHeartbeatHint', { days: data.pushHealth.heartbeatDays })}
				</small>
			{/if}
		</div>
	{/if}

	<details style="margin-top: var(--space-3);">
		<summary>{tr('settings.ntfyFallback')}</summary>
		{#if form?.ntfyError}<div class="alert-error" role="alert">{form.ntfyError}</div>{/if}
		{#if form?.ntfySaved}<p role="status" style="color: var(--color-ok);">{tr('settings.saved')}</p>{/if}
		<form method="POST" action="?/saveNtfy" {@attach enhance(() => async ({ update }) => update({ reset: false }))}>
			<label for="ntfyTopic">{tr('settings.ntfyTopic')}</label>
			<input id="ntfyTopic" name="ntfyTopic" type="url" placeholder="https://ntfy.sh/mein-geheimes-topic" value={data.ntfyTopic} />
			<button>{tr('settings.ntfySave')}</button>
		</form>
	</details>
</div>

<div class="card">
	<strong>{tr('settings.servers')}</strong>
	<p><a href="/settings/servers">{tr('settings.manageServers')} →</a></p>
	<p><a href="/settings/git">{tr('settings.gitBackend')} →</a></p>
	<p><a href="/settings/registries">{tr('settings.registries')} →</a></p>
</div>
