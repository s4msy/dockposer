<script lang="ts">
	import type { PageData } from './$types';
	import { page } from '$app/state';
	import { translator } from '#lib/i18n/index.ts';
	let { data }: { data: PageData } = $props();
	const t = $derived(translator(page.data.locale ?? 'en'));

	const stacksFor = $derived((serverId: number) => data.stacks.filter((s) => s.serverId === serverId));
</script>

<h1>Dockposer</h1>

{#if data.servers.length > 0 && (data.push.total === 0 || data.push.failing >= data.push.total)}
	<a
		href="/settings"
		class="card"
		style="display: block; border-color: var(--color-crit); color: inherit; text-decoration: none;"
	>
		<strong style="color: var(--color-crit);" role="alert">{t('overview.pushBrokenTitle')}</strong>
		<p style="color: var(--color-text-dim); margin: 0;">
			{data.push.total === 0 ? t('overview.pushNone') : t('overview.pushFailing')}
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
			<span class="dot {server.status === 'online' ? 'running' : 'stopped'}" aria-label={server.status}></span>
			{#if server.podsEnabled}<small class="runtime" title={t('overview.podmanTitle')}>Podman {server.podmanVersion}</small>{/if}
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
		<ul style="list-style:none; padding:0; margin:var(--space-2) 0 0;">
			{#each stacksFor(server.id) as stack (stack.id)}
				<li style="padding:0; border-top:1px solid var(--color-border);">
					<a href="/{stack.kind === 'stack' ? 'stacks' : 'pods'}/{server.id}/{encodeURIComponent(stack.name)}{stack.kind === 'podroot' ? '?scope=root' : ''}" style="display:flex; align-items:center; gap:var(--space-2); padding:var(--space-3) 0; text-decoration:none; color:inherit; min-height:44px;">
					<span class="dot {stack.state}"></span>
					{stack.name}
					{#if stack.kind === 'pod'}<small class="kind-badge">Podman</small>{:else if stack.kind === 'podroot'}<small class="kind-badge">Podman · root</small>{/if}
					{#if stack.state === 'partial'}
						<small>{stack.servicesRunning}/{stack.servicesTotal}</small>
					{:else if stack.state === 'unhealthy'}
						<small style="color: var(--color-warn);">unhealthy</small>
					{/if}
					{#if stack.drift}<small style="color:var(--color-warn)">{t('overview.drift')}</small>{/if}
					{#if stack.updatesCount > 0}<small style="color:var(--color-warn); margin-left:auto;">{stack.updatesCount}↑</small>{/if}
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
			{@const list = data.unmanaged[server.id]}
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
	.runtime { color: var(--color-text-dim); font-size: 0.8rem; }
	.kind-badge {
		font-size: 0.7rem;
		padding: 0 var(--space-1);
		border: 1px solid var(--color-border);
		border-radius: 4px;
		color: var(--color-text-dim);
	}
</style>
