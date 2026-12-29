<script lang="ts">
	// Haken „Auch die Volumes löschen“ im Löschformular. Ohne Antwort vom Agent bleibt er weg.
	import { page } from '$app/state';
	import { translator } from '#lib/i18n/index.ts';
	import type { StackKind } from '#lib/updates.ts';
	import { formatBytes, type LeftVolume } from '#lib/leftovers.ts';

	let { serverId, stack, kind }: { serverId: number; stack: string; kind: StackKind } = $props();
	const locale = $derived(page.data.locale ?? 'en');
	const t = $derived(translator(locale));
	let volumes = $state<LeftVolume[]>([]);

	$effect(() => {
		fetch(`/api/leftovers/${serverId}?volumesOf=${encodeURIComponent(stack)}&kind=${kind}`)
			.then(async (r) => (volumes = r.ok ? await r.json() : []))
			.catch(() => {});
	});
</script>

{#if volumes.length}
	<label>
		<input type="checkbox" name="volumes" value={JSON.stringify(volumes.map((v) => v.name))} />
		<span>{t('left.withStack', { names: volumes.map((v) => (v.bytes === null ? v.name : `${v.name} (${formatBytes(v.bytes, locale)})`)).join(', ') })}</span>
	</label>
{/if}

<style>
	label { display: flex; align-items: center; gap: var(--space-2); min-height: 44px; margin-bottom: var(--space-2); }
	input { width: auto; min-height: 0; margin: 0; flex-shrink: 0; }
	span { overflow-wrap: anywhere; }
</style>
