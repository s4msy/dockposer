<script lang="ts">
	// Aufräumen für einen ganzen Server, sortiert nach Stack. Geladen wird erst
	// beim Aufklappen: Das Messen kostet den Server Zeit.
	import { page } from '$app/state';
	import { translator } from '#lib/i18n/index.ts';
	import { bulkImages, bulkRequests, formatBytes, groupBytes, groupKey, loadLeftovers, type LeftoverGroup, type LeftoverReport, type LeftoverRequest } from '#lib/leftovers.ts';
	import { removeLeftovers, summarize } from './leftovers';
	import LeftoverItems from './LeftoverItems.svelte';

	let { serverId }: { serverId: number } = $props();
	const locale = $derived(page.data.locale ?? 'en');
	const t = $derived(translator(locale));

	let open = $state(false);
	let report = $state<LeftoverReport | null>(null);
	let problem = $state('');
	let message = $state('');
	let busy = $state(false);
	let abort: AbortController | undefined;

	async function load(fresh = false) {
		abort?.abort();
		const own = (abort = new AbortController());
		busy = true;
		problem = '';
		try {
			report = await loadLeftovers(serverId, own.signal, fresh);
		} catch (e) {
			if (own.signal.aborted) return;
			problem = e instanceof Error ? e.message : String(e);
		}
		busy = false;
	}
	$effect(() => {
		if (open) load();
		return () => abort?.abort();
	});

	async function remove(what: LeftoverRequest[]) {
		busy = true;
		message = await removeLeftovers(serverId, what, t, locale);
		await load();
	}

	const bulk = $derived(bulkImages(report?.groups ?? []));
	const title = (g: LeftoverGroup) =>
		!g.stacks.length ? t('left.unknown') : g.gone ? t(g.kind === 'stack' ? 'left.gone' : 'left.gonePod', { name: g.stacks.join(', ') }) : g.stacks.join(', ');
</script>

<details style="margin-top: var(--space-2);" bind:open>
	<summary style="padding: var(--space-3) 0;">{t('left.serverTitle')}</summary>
	{#if message}<p role="status">{message}</p>{/if}
	{#if problem}<div class="alert-error" role="alert">{problem}</div>{/if}
	{#if busy && !report}<p style="color: var(--color-text-dim);">{t('left.measuring')}</p>{/if}

	{#if report}
		{#if report.groups.length === 0}<p>{t('left.none')}</p>{/if}
		{#if bulk.length}
			<button
				disabled={busy}
				onclick={() => confirm(t('left.confirmImages', { count: bulk.length })) && remove(bulkRequests(report!.groups))}
			>{t('left.deleteAllImages', { size: formatBytes(bulk.reduce((n, i) => n + i.bytes, 0), locale) })}</button>
		{/if}
		{#each report.groups as group (groupKey(group))}
			<details class="group">
				<summary>
					<span><strong>{title(group)}</strong>{#if group.kind !== 'stack'}&nbsp;<small class="kind">{group.kind === 'pod' ? 'Podman' : 'Podman · root'}</small>{/if} <small>{summarize([group], t)}</small></span>
					<span>{groupBytes(group) ? formatBytes(groupBytes(group), locale) : ''}</span>
				</summary>
				<LeftoverItems {group} {busy} onRemove={remove} />
			</details>
		{/each}
		{#each report.problems as p (p)}<p style="color: var(--color-warn);">{p}</p>{/each}
		{#if report.unchecked.length}
			<p style="color: var(--color-warn);">{t('left.unchecked', { stacks: report.unchecked.join(', ') })}</p>
		{/if}
		<button class="again" disabled={busy} onclick={() => load(true)}>{busy ? t('left.measuring') : t('left.again')}</button>
	{/if}
</details>

<style>
	.group { border-top: 1px solid var(--color-border); padding: var(--space-1) 0; }
	.group:first-of-type { margin-top: var(--space-3); }
	.group summary { display: flex; align-items: center; gap: var(--space-3); min-height: 44px; cursor: pointer; }
	.group summary::before { content: '▸'; color: var(--color-text-dim); }
	.group[open] summary::before { content: '▾'; }
	.group summary span:first-child { flex: 1; min-width: 0; overflow-wrap: anywhere; }
	.group summary span:last-child { white-space: nowrap; }
	small { color: var(--color-text-dim); }
	.kind { font-size: 0.7rem; padding: 0 var(--space-1); border: 1px solid var(--color-border); border-radius: 4px; white-space: nowrap; }
	.again { margin-top: var(--space-3); background: transparent; color: var(--color-text); border: 1px solid var(--color-control); }
</style>
