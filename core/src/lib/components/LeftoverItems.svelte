<script lang="ts">
	// Inhalt einer Gruppe von Resten: Images und Container gesammelt, Volumes
	// einzeln löschbar. Ordner werden nur gezeigt.
	import { page } from '$app/state';
	import { translator } from '#lib/i18n/index.ts';
	import { formatBytes, type LeftoverGroup, type LeftoverRequest } from '#lib/leftovers.ts';

	let { group, busy, onRemove }: { group: LeftoverGroup; busy: boolean; onRemove: (what: LeftoverRequest[]) => void } = $props();
	const locale = $derived(page.data.locale ?? 'en');
	const t = $derived(translator(locale));

	const size = (n: number | null) => (n === null ? t('left.sizeUnknown') : formatBytes(n, locale));
	const sum = $derived(group.images.reduce((n, i) => n + i.bytes, 0));
	const nameless = (id: string) => t('left.nameless', { id: id.replace('sha256:', '').slice(0, 12) });
	const date = (v: number | string | undefined) => {
		const d = new Date(typeof v === 'number' ? v * 1000 : (v ?? ''));
		return Number.isNaN(d.getTime()) || d.getTime() <= 0 ? '' : d.toLocaleDateString(locale);
	};
</script>

{#if group.images.length}
	<section>
		<strong>{t('left.images')}</strong>
		<ul>
			{#each group.images as im (im.id)}
				<li><span>{im.name ?? nameless(im.id)} <small>{date(im.created)}</small></span><span>{size(im.bytes)}</span></li>
			{/each}
		</ul>
		<button
			disabled={busy}
			onclick={() => confirm(t('left.confirmImages', { count: group.images.length })) && onRemove([{ kind: group.kind, images: group.images.map((i) => i.id) }])}
		>{t('left.deleteImages', { size: size(sum) })}</button>
	</section>
{/if}

{#if group.containers.length}
	<section>
		<strong>{t('left.containers')}</strong>
		<ul>
			{#each group.containers as c (c.id)}
				<li><span>{c.name}</span><span>{c.state === 'running' ? t('left.stillRunning') : t('left.stopped')}</span></li>
			{/each}
		</ul>
		<button
			disabled={busy}
			onclick={() =>
				confirm(t('left.confirmContainers', { names: group.containers.map((c) => c.name).join(', ') })) &&
				onRemove([{ kind: group.kind, containers: group.containers.map((c) => c.id) }])}
		>{t('left.deleteContainers')}</button>
	</section>
{/if}

{#if group.volumes.length}
	<section>
		<strong>{t(group.kind === 'stack' ? 'left.volumes' : 'left.volumesPod')}</strong>
		<ul>
			{#each group.volumes as v (v.name)}
				{const label = $derived(v.anonymous ? nameless(v.name) : v.name)}
				<li>
					<span>{label} <small>{date(v.created)}</small></span>
					<span>{size(v.bytes)}</span>
					<button
						class="danger"
						disabled={busy}
						aria-label={t('left.deleteVolume', { name: label })}
						onclick={() => confirm(t('left.confirmVolume', { name: label, size: size(v.bytes) })) && onRemove([{ kind: group.kind, volumes: [v.name] }])}
					>{t('left.delete')}</button>
				</li>
			{/each}
		</ul>
	</section>
{/if}

{#if group.folders.length}
	<section>
		<strong>{t(group.kind === 'stack' ? 'left.folders' : 'left.foldersPod')}</strong>
		<ul>
			{#each group.folders as f (f.name)}
				<li><span>{f.name}/</span><span>{f.partial ? (f.bytes ? t('left.atLeast', { size: size(f.bytes) }) : t('left.sizeUnknown')) : size(f.bytes)}</span></li>
			{/each}
		</ul>
		<small>{t('left.foldersHint')}</small>
	</section>
{/if}

<style>
	section { margin-top: var(--space-3); }
	ul { list-style: none; padding: 0; margin: var(--space-1) 0 var(--space-2); }
	li { display: flex; align-items: center; gap: var(--space-3); padding: var(--space-2) 0; border-top: 1px solid var(--color-border); }
	li span:first-child { flex: 1; min-width: 0; overflow-wrap: anywhere; }
	li span:nth-child(2) { white-space: nowrap; color: var(--color-text-dim); }
	small { color: var(--color-text-dim); }
	section > button { width: auto; background: transparent; color: var(--color-primary); border: 1px solid var(--color-primary); }
	.danger { width: auto; min-height: 44px; background: transparent; color: var(--color-crit); border: 1px solid var(--color-crit); }
</style>
