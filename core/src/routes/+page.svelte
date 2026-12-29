<script lang="ts">
	import type { PageData } from './$types';
	import { page } from '$app/state';
	import { refreshAll } from '$app/navigation';
	import { updateKey, watchUpdating } from '#lib/updating.ts';
	import { translator } from '#lib/i18n/index.ts';
	import type { ServerUsage } from '#lib/updates.ts';
	let { data }: { data: PageData } = $props();
	const t = $derived(translator(page.data.locale ?? 'en'));

	const locale = $derived(page.data.locale ?? 'en');

	const STATE = {
		running: 'overview.stateRunning',
		partial: 'overview.statePartial',
		unhealthy: 'overview.stateUnhealthy',
		stopped: 'overview.stateStopped',
		unknown: 'overview.stateUnknown'
	} as const;

	// Verbrauch nur, wo ihn die Tabelle zeigt (ab Handy quer) — und nur
	// einmal je Öffnen/Zurückkehren: Jede Messung kostet den Server ~2 Sekunden
	// Arbeit über alle Container, dauerndes Abfragen wäre das nicht wert.
	let usage = $state<Record<number, ServerUsage | null>>({});
	let loading = $state(false);
	$effect(() => {
		const wide = window.matchMedia('(min-width: 640px)');
		let last = 0;
		async function load() {
			if (!wide.matches || document.hidden || Date.now() - last < 30_000) return;
			last = Date.now();
			loading = true;
			try {
				const res = await fetch('/api/usage');
				if (res.ok) usage = await res.json();
			} catch {
				/* Zahlen sind Beiwerk — die Übersicht steht auch ohne sie */
			} finally {
				loading = false;
			}
		}
		load();
		wide.addEventListener('change', load);
		document.addEventListener('visibilitychange', load);
		return () => {
			wide.removeEventListener('change', load);
			document.removeEventListener('visibilitychange', load);
		};
	});

	const updating = $derived(data.stacks.filter((s) => s.updating).map((s) => updateKey(s.serverId, s.kind, s.name)));
	$effect(() => watchUpdating(updating, refreshAll));

	const cpu = (n: number) =>
		n.toLocaleString(locale, { minimumFractionDigits: n < 10 ? 1 : 0, maximumFractionDigits: n < 10 ? 1 : 0 }) + '\u00a0%';
	function size(bytes: number): string {
		const [div, unit] = bytes >= 1e9 ? [1e9, 'GB'] : [1e6, 'MB'];
		const n = bytes / div;
		return n.toLocaleString(locale, { maximumFractionDigits: n < 10 ? 1 : 0 }) + '\u00a0' + unit;
	}
	const describe = (u: { service: string; from?: string; to?: string }) =>
		u.from && u.to && u.from !== u.to ? `${u.service} ${u.from} → ${u.to}` : u.service;

	const stacksFor = $derived((serverId: number) => data.stacks.filter((s) => s.serverId === serverId));
</script>

<h1>Dockposer</h1>

{#if data.servers.length > 0 && (data.push.total === 0 || data.push.failing >= data.push.total)}
	<a
		href="/settings"
		class="card"
		style="display: block; border-color: var(--color-crit); color: inherit; text-decoration: none;"
	>
		<strong style="color: var(--color-crit);" role="alert">{t(data.push.total === 0 ? 'overview.pushBrokenTitle' : 'overview.pushFailedTitle')}</strong>
		<p style="color: var(--color-text-dim); margin: 0;">
			{data.push.total === 0
				? t('overview.pushNone')
				: t('overview.pushFailing', {
						date: data.push.lastErrorAt ? new Date(data.push.lastErrorAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }) : '',
						error: data.push.lastError ?? ''
					})}
		</p>
	</a>
{/if}

{#if data.servers.length === 0}
	<div class="card">
		<p>{t('overview.noServers')}</p>
		<p><a href="/settings/servers">{t('overview.addFirst')}</a></p>
	</div>
{/if}

<div class="server-grid">
{#each data.servers as server (server.id)}
	<div class="card" style="margin-bottom: 0;">
		<div class="server-head">
			<span class="server-name">{server.name}</span>
			<span class="dot {server.status === 'online' ? 'running' : 'stopped'}" role="img" aria-label={server.status}></span>
			{#if server.podsEnabled}<small class="runtime" title={t('overview.podmanTitle')}>Podman {server.podmanVersion}</small>{/if}
			{#if usage[server.id]?.disk}<small class="runtime wide">{t('overview.diskFree', { size: size(usage[server.id]!.disk!.free) })}</small>{/if}
			<span style="margin-left: auto; display: flex; gap: var(--space-3);">
				{#if server.dockerEnabled}
					<a href="/servers/{server.id}/new-stack" style="text-decoration: none;">{t('overview.newStack')}</a>
				{/if}
				{#if server.podsEnabled}
					<a href="/servers/{server.id}/new-pod" style="text-decoration: none;">{t('overview.newPod')}</a>
				{/if}
			</span>
		</div>
		{#if server.podsProblem}
			<small style="display: block; color: var(--color-warn);">{t('overview.podsProblem', { problem: server.podsProblem })}</small>
		{/if}
		{#if stacksFor(server.id).length > 0}
			<div class="cols">
				<span>{t('overview.colName')}</span><span>{t('overview.colState')}</span><span class="num full">{t('overview.colContainers')}</span>
				<span class="num">CPU</span><span class="num">RAM</span><span>{t('overview.colUpdates')}</span><span class="full">{t('overview.colLastUpdate')}</span>
			</div>
		{/if}
		<ul style="list-style:none; padding:0; margin:var(--space-2) 0 0;">
			{#each stacksFor(server.id) as stack (stack.id)}
				{const use = $derived(usage[server.id]?.items[`${stack.kind}:${stack.name}`])}
				<li style="padding:0; border-top:1px solid var(--color-border);">
					<a class={['row', { updating: stack.updating }]} href="/{stack.kind === 'stack' ? 'stacks' : 'pods'}/{server.id}/{encodeURIComponent(stack.name)}{stack.kind === 'podroot' ? '?scope=root' : ''}">
						<span class="name">
							<span class="dot {stack.updating ? 'unknown' : stack.foreignDirs.length ? 'partial' : stack.state}"></span>
							{stack.name}
							<span class="narrow sr-only">{stack.updating ? '' : t(STATE[stack.state])}</span>
							{#if stack.kind === 'pod'}<small class="kind-badge">Podman</small>{:else if stack.kind === 'podroot'}<small class="kind-badge">Podman · root</small>{/if}
							<span class="narrow">
								{#if stack.updating}
									<small>{t('overview.updating')}</small>
								{:else if stack.state === 'partial'}
									<small>{stack.servicesRunning}/{stack.servicesTotal}</small>
								{:else if stack.state === 'unhealthy'}
									<small class="warn">unhealthy</small>
								{/if}
								{#if stack.drift && !stack.updating}<small class="warn">{t('overview.drift')}</small>{/if}
								{#if stack.foreignDirs.length}<small class="warn">{t('overview.foreign')}</small>{/if}
							</span>
						</span>
						{#if stack.updates.length > 0 && !stack.updating}<small class="narrow warn" style="margin-left:auto;">{stack.updates.length}↑</small>{/if}

						{#if stack.updating}
							<span class="wide">{t('overview.updating')}</span>
						{:else}
						<span class="wide {stack.foreignDirs.length ? 'warn' : stack.state === 'running' ? '' : stack.state === 'stopped' ? 'crit' : 'warn'}">
							{t(STATE[stack.state])}{#if stack.state === 'partial'}<span class="compact">&nbsp;{stack.servicesRunning}/{stack.servicesTotal}</span>{/if}
							{#if stack.foreignDirs.length}· <span title={stack.foreignDirs.join('\n')}>{t('overview.foreign')}</span>{/if}
							{#if stack.drift}<span class="warn">· {t('overview.drift')}</span>{/if}
							{#if stack.openAlerts > 0}<span class="crit" title={t('overview.openAlertsTitle')}>· ⚠ {t('overview.openAlerts', { count: stack.openAlerts })}</span>{/if}
						</span>
						{/if}
						<span class="wide num full">{stack.servicesRunning}/{stack.servicesTotal}</span>
						<span class="wide num">{use ? cpu(use.cpu) : loading ? '…' : '–'}</span>
						<span class="wide num">{use ? size(use.mem) : loading ? '…' : '–'}</span>
						<span class="wide clip">
							{#if stack.updates.length > 0}
								{const u = $derived(stack.updates[0])}
								<span class="warn" title={stack.updates.map(describe).join('\n')}>{describe(u)}{stack.updates.length > 1 ? ` ${t('overview.moreUpdates', { count: stack.updates.length - 1 })}` : ''}</span>
							{:else}
								<span class="dim">{t(stack.checked ? 'overview.upToDate' : 'overview.notChecked')}</span>
							{/if}
							{#if stack.automatic && !stack.foreignDirs.length}<span class="dim">· {t('overview.auto')}</span>{/if}
							{#if stack.noAuto}<span class={stack.updates.length ? 'warn' : 'dim'}>· {t('overview.noAutoUpdate')}</span>{/if}
						</span>
						<span class="wide dim full">
							{#if stack.lastRun}
								{new Date(stack.lastRun.at).toLocaleDateString(locale, { dateStyle: 'medium' })}
								{#if stack.lastRun.result === 'rolled_back'}<span class="crit">· {t('overview.rolledBack')}</span>
								{:else if stack.lastRun.result === 'failed'}<span class="crit">· {t('overview.updateFailed')}</span>{/if}
							{:else}–{/if}
						</span>
					</a>
				</li>
			{/each}
		</ul>

		{#if (data.hiddenPerServer[server.id] ?? 0) > 0}
			<p style="margin: var(--space-2) 0 0; color: var(--color-text-dim); font-size: 0.85rem;">
				{data.hiddenPerServer[server.id] === 1
					? t('overview.hiddenStack', { count: 1 })
					: t('overview.hiddenStacks', { count: data.hiddenPerServer[server.id] })} ·
				<a href="/settings">{t('overview.showAgain')}</a>
			</p>
		{:else if stacksFor(server.id).length === 0 && !data.hideStopped}
			<p style="margin: var(--space-2) 0 0; color: var(--color-text-dim); font-size: 0.85rem;">
				{t('overview.noStacks')}
			</p>
		{/if}

		{#if (data.unmanaged[server.id] ?? []).length > 0}
			{const list = $derived(data.unmanaged[server.id])}
			<details style="margin-top: var(--space-2); border-top: 1px solid var(--color-border); padding-top: var(--space-2);">
				<summary style="color: var(--color-text-dim); cursor: pointer; min-height: 44px; display: flex; align-items: center;">
					<span style="color: var(--color-warn);">⚠</span>&nbsp;{t('overview.unmanaged', { count: list.length, path: server.stacksPath })}
				</summary>
				<ul style="list-style: none; padding: 0; margin: var(--space-2) 0 0;">
					{#each list as c (c.name)}
						<li style="padding: var(--space-2) 0; border-top: 1px solid var(--color-border);">
							<code>{c.name}</code>
							<small style="display: block; color: var(--color-text-dim);">
								{c.image}
								{#if c.kind === 'standalone'}
									· {t('overview.standalone')}
								{:else if c.working_dir}
									· {t('overview.externalStack', { project: c.project ?? '', dir: c.working_dir })}
								{:else}
									· {t('overview.externalStackNoDir', { project: c.project ?? '' })}
								{/if}
							</small>
						</li>
					{/each}
				</ul>
				<small style="display: block; margin-top: var(--space-2); color: var(--color-text-dim);">
					{t('overview.unmanagedHint', { path: server.stacksPath })}
				</small>
			</details>
		{/if}
	</div>
{/each}
</div>

<style>
	.row {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: var(--space-3) 0;
		min-height: 44px;
		text-decoration: none;
		color: inherit;
	}
	.name { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
	.dot { flex-shrink: 0; }
	.warn { color: var(--color-warn); }
	/* Ausgegraut über die Farbe statt Deckkraft — sonst zu wenig Kontrast */
	.updating, .updating .warn { color: var(--color-text-dim); }
	.updating .dot { border-style: dashed; animation: turn 3s linear infinite; }
	@keyframes turn { to { transform: rotate(1turn); } }
	@media (prefers-reduced-motion: reduce) { .updating .dot { animation: none; } }
	.crit { color: var(--color-crit); }
	.dim { color: var(--color-text-dim); }
	.wide, .cols { display: none; }

	/* Handy quer und Tablet: dieselbe Tabelle ohne Containerzahl und letztes Update */
	@media (min-width: 640px) {
		.narrow { display: none; }
		.wide { display: inline; }
		.row, .cols {
			display: grid;
			grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) 56px 68px minmax(0, 1.4fr);
			column-gap: var(--space-3);
		}
		.row {
			padding: var(--space-2) var(--card-pad);
			margin: 0 calc(-1 * var(--card-pad));
			font-size: 0.95rem;
		}
		.row:hover { background: color-mix(in srgb, var(--color-primary) 6%, transparent); }
		.row:focus-visible { outline-offset: -3px; }
		.name { font-weight: 600; }
		.cols { color: var(--color-text-dim); font-size: 0.8rem; margin-top: var(--space-3); }
		.num { text-align: right; font-variant-numeric: tabular-nums; }
		.clip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
		.full { display: none; }
		.name { flex-wrap: wrap; row-gap: 0; }
	}
	@media (min-width: 1000px) {
		.row, .cols {
			grid-template-columns: minmax(200px, 1.5fr) minmax(130px, 1.1fr) 80px 70px 80px minmax(200px, 2fr) minmax(150px, 1fr);
			column-gap: var(--space-4);
		}
		.full { display: inline; }
		.compact { display: none; }
		.name { flex-wrap: nowrap; }
		/* Abstand zwischen rechtsbündiger Zahl und linksbündigem Text */
		.row > :nth-last-child(2), .cols > :nth-last-child(2) { padding-left: var(--space-4); }
	}
	.runtime { color: var(--color-text-dim); font-size: 0.8rem; }
	.kind-badge {
		font-size: 0.7rem;
		padding: 0 var(--space-1);
		border: 1px solid var(--color-border);
		border-radius: 4px;
		color: var(--color-text-dim);
	}
</style>
