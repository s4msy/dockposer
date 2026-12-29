<script lang="ts">
	// „Reste: 3 alte Images, 1 Volume · 4,2 GB" — erscheint nur, wenn es welche gibt.
	import { page } from '$app/state';
	import { translator } from '#lib/i18n/index.ts';
	import type { StackKind } from '#lib/updates.ts';
	import { formatBytes, groupBytes, groupKey, loadLeftovers, type LeftoverGroup, type LeftoverRequest } from '#lib/leftovers.ts';
	import { removeLeftovers, summarize } from './leftovers';
	import LeftoverItems from './LeftoverItems.svelte';

	/** version: ändert sie sich, wird neu geladen */
	let { serverId, stack, kind = 'stack', paused, version }: { serverId: number; stack: string; kind?: StackKind; paused: boolean; version: unknown } = $props();
	const locale = $derived(page.data.locale ?? 'en');
	const t = $derived(translator(locale));

	let groups = $state<LeftoverGroup[]>([]);
	let busy = $state(false);
	let message = $state('');
	let reload = $state(0);

	$effect(() => {
		void [version, reload];
		if (paused) return;
		const abort = new AbortController();
		loadLeftovers(serverId, abort.signal)
			.then((r) => (groups = r.groups.filter((g) => !g.gone && g.kind === kind && g.stacks.includes(stack))))
			.catch(() => {}); // Beiwerk: Ohne Antwort fehlt die Zeile einfach
		return () => abort.abort();
	});

	const bytes = $derived(groups.reduce((n, g) => n + groupBytes(g), 0));

	async function remove(what: LeftoverRequest[]) {
		busy = true;
		message = await removeLeftovers(serverId, what, t, locale);
		busy = false;
		reload++;
	}
</script>

{#if message}<p role="status" style="color: var(--color-text-dim);">{message}</p>{/if}
{#if groups.length}
	<details class="card">
		<summary>
			<span><strong>{t('left.title')}</strong> {summarize(groups, t)}{#if bytes > 0}{' · ' + formatBytes(bytes, locale)}{/if}</span>
		</summary>
		{#each groups as group (groupKey(group))}
			{#if group.stacks.length > 1}<p style="color: var(--color-text-dim);">{t('left.shared', { stacks: group.stacks.join(', ') })}</p>{/if}
			<LeftoverItems {group} {busy} onRemove={remove} />
		{/each}
	</details>
{/if}

<style>
	summary { display: flex; align-items: center; gap: var(--space-2); min-height: 44px; cursor: pointer; }
	summary::before { content: '▸'; color: var(--color-text-dim); }
	details[open] summary::before { content: '▾'; }
</style>
