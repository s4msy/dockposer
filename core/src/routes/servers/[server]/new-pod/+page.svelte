<script lang="ts">
	import type { ActionData, PageData } from './$types';
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import { translator } from '#lib/i18n/index.ts';
	import CodeEditor from '#lib/components/CodeEditor.svelte';
	let { data, form }: { data: PageData; form: ActionData } = $props();
	const t = $derived(translator(page.data.locale ?? 'en'));

	// Zwei Vorlagen: ein Pod mit erstem Container, oder ein einzelner Container
	// ohne Pod. Dateinamen und Verweise folgen dem Namen, solange die Datei noch
	// nicht angefasst wurde — danach gehört der Text dem Menschen.
	type Kind = 'pod' | 'single';
	let kind = $state<Kind>('pod');
	// svelte-ignore state_referenced_locally — nur Startwert, danach Entwurf
	let name = $state(form?.name ?? '');
	const n = $derived(name.trim() || 'NAME');

	const podText = (x: string) => `[Pod]
PodName=${x}
PublishPort=127.0.0.1:8080:80

[Install]
WantedBy=default.target
`;
	const containerText = (x: string, svc: string, image: string) => `[Container]
ContainerName=${x}-${svc || 'NAME'}
Image=${image}
Pod=${x}.pod
AutoUpdate=registry

[Service]
Restart=always
`;
	const singleText = (x: string) => `[Container]
ContainerName=${x}
Image=docker.io/library/nginx:alpine
PublishPort=127.0.0.1:8080:80
AutoUpdate=registry

[Service]
Restart=always

[Install]
WantedBy=default.target
`;

	// svc: nur Container im Pod — ihr Kurzname (z. B. valkey) bestimmt Datei- und
	// Containernamen: <pod>-<svc>.container
	let nextId = 0;
	type Draft = {
		id?: number;
		svc?: string;
		image?: string;
		file: (x: string, svc: string) => string;
		text: (x: string, svc: string, image: string) => string;
		content: string;
		touched: boolean;
	};
	let drafts = $state<Draft[]>([]);
	const containerDraft = (svc: string, image: string): Draft => ({
		id: nextId++,
		svc,
		image,
		file: (x, s) => `${x}-${s || '…'}.container`,
		text: containerText,
		content: containerText(n, svc, image),
		touched: false
	});
	function reset(k: Kind) {
		drafts =
			k === 'pod'
				? [
						{ file: (x) => `${x}.pod`, text: podText, content: podText(n), touched: false },
						containerDraft('app', 'docker.io/library/nginx:alpine')
					]
				: [{ file: (x) => `${x}.container`, text: singleText, content: singleText(n), touched: false }];
	}
	reset('pod');

	$effect(() => {
		for (const d of drafts) if (!d.touched) d.content = d.text(n, d.svc ?? '', d.image ?? '');
	});

	const SVC_RE = /^[a-z0-9][a-z0-9_.-]*$/;
	const containers = $derived(drafts.filter((d) => d.svc !== undefined));
	const svcProblem = $derived(
		containers.some((d) => !SVC_RE.test(d.svc ?? '')) ||
			new Set(containers.map((d) => d.svc)).size !== containers.length
	);
	function addContainer() {
		drafts.push(containerDraft('', 'docker.io/library/IMAGE:TAG'));
	}

	// Rootless (Benutzer) oder rootful (root) — nur zur Wahl, wenn der Agent beides bedient
	// svelte-ignore state_referenced_locally — nur Startwert, danach Auswahl
	let scope = $state<'user' | 'root'>(form?.scope === 'root' ? 'root' : 'user');
	$effect(() => {
		if (!data.scopes.some((s) => s.name === scope) && data.scopes[0]) scope = data.scopes[0].name;
	});
</script>

<h1>{t('newpod.title')} <small style="color: var(--color-text-dim); font-weight: 400;">{t('stack.onServer', { server: data.server.name })}</small></h1>
<p><a href="/">{t('stack.backToOverview')}</a></p>

{#if form?.error}
	<div class="alert-error" role="alert" style="white-space: pre-wrap; overflow-wrap: anywhere;">{form.error}</div>
{/if}

<form method="POST" class="card" {@attach enhance(() => async ({ update }) => update({ reset: false }))}>
	<label for="name">{t('newpod.nameLabel')}</label>
	<input id="name" name="name" placeholder={t('newpod.namePlaceholder')} required autocomplete="off" bind:value={name} />

	{#if data.scopes.length > 1}
		<fieldset style="border: none; padding: 0; margin: 0 0 var(--space-3); display: flex; gap: var(--space-3); flex-wrap: wrap;">
			{#each data.scopes as sc (sc.name)}
				<label style="display: flex; gap: var(--space-2); align-items: flex-start; font-weight: 400; flex: 1; min-width: 14rem; margin: 0;">
					<input type="radio" name="scope" value={sc.name} bind:group={scope} style="width: auto; margin-top: 0.3em;" />
					<span>
						{sc.name === 'root' ? t('newpod.scopeRoot') : t('newpod.scopeUser')}
						<small style="display: block; color: var(--color-text-dim);">{sc.name === 'root' ? '/etc/containers/systemd' : t('newpod.scopeUserHint', { user: sc.user || '—' })}</small>
					</span>
				</label>
			{/each}
		</fieldset>
	{:else}
		<input type="hidden" name="scope" value={scope} />
	{/if}

	<fieldset style="border: none; padding: 0; margin: 0 0 var(--space-3); display: flex; gap: var(--space-3); flex-wrap: wrap;">
		<label style="display: flex; gap: var(--space-2); align-items: flex-start; font-weight: 400; flex: 1; min-width: 14rem; margin: 0;">
			<input type="radio" name="kindChoice" value="pod" checked={kind === 'pod'} onchange={() => { kind = 'pod'; reset('pod'); }} style="width: auto; margin-top: 0.3em;" />
			<span>{t('newpod.kindPod')}<small style="display: block; color: var(--color-text-dim);">{t('newpod.kindPodHint')}</small></span>
		</label>
		<label style="display: flex; gap: var(--space-2); align-items: flex-start; font-weight: 400; flex: 1; min-width: 14rem; margin: 0;">
			<input type="radio" name="kindChoice" value="single" checked={kind === 'single'} onchange={() => { kind = 'single'; reset('single'); }} style="width: auto; margin-top: 0.3em;" />
			<span>{t('newpod.kindSingle')}<small style="display: block; color: var(--color-text-dim);">{t('newpod.kindSingleHint')}</small></span>
		</label>
	</fieldset>

	{#each drafts as d, i (d.id ?? `f${i}`)}
		<input type="hidden" name="file.{i}.name" value={d.file(n, d.svc ?? '')} />
		{#if d.svc !== undefined}
			<div style="display: flex; gap: var(--space-2); align-items: center; margin-bottom: var(--space-1);">
				<input
					aria-label={t('newpod.containerName')}
					placeholder="valkey"
					autocomplete="off"
					bind:value={d.svc}
					style="flex: 1; margin: 0;"
				/>
				{#if containers.length > 1}
					<button
						type="button"
						aria-label={t('newpod.removeContainer')}
						onclick={() => drafts.splice(i, 1)}
						style="width: auto; min-height: 36px; padding: 0 var(--space-3); background: transparent; color: var(--color-text-dim); border: 1px solid var(--color-control);"
					>✕</button>
				{/if}
			</div>
		{/if}
		<label for="file{i}"><code>{d.file(n, d.svc ?? '')}</code></label>
		<div style="margin-bottom: var(--space-3);">
			<CodeEditor
				id="file{i}"
				name="file.{i}.content"
				bind:value={() => d.content, (v) => { if (v !== d.content) { d.content = v; d.touched = true; } }}
				fileName={d.file(n, d.svc ?? '')}
				rows={kind === 'pod' && i === 0 ? 8 : 10}
			/>
		</div>
	{/each}
	{#if kind === 'pod'}
		<button
			type="button"
			onclick={addContainer}
			style="margin-bottom: var(--space-3); background: transparent; color: var(--color-primary); border: 1px dashed var(--color-primary);"
		>+ {t('newpod.addContainer')}</button>
	{/if}

	{#if data.gitReady[scope]}
		<label style="display: flex; gap: var(--space-2); align-items: center; font-weight: 400;">
			<input type="checkbox" name="git" checked style="width: auto;" />
			{t('newpod.git')}
		</label>
	{/if}

	<button disabled={!name.trim() || svcProblem}>{t('newpod.create')}</button>
</form>
