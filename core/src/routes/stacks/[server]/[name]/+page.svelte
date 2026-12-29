<script lang="ts">
	import type { ActionData, PageData } from './$types';
	import { enhance } from '$app/forms';
	import { refreshAll } from '$app/navigation';
	import { page } from '$app/state';
	import { translator } from '#lib/i18n/index.ts';
	import CodeEditor from '#lib/components/CodeEditor.svelte';
	import UpdatesCard from '#lib/components/UpdatesCard.svelte';
	import { updateKey, watchUpdating } from '#lib/updating.ts';
	import StackLeftovers from '#lib/components/StackLeftovers.svelte';
	import { formatBytes, type LeftVolume } from '#lib/leftovers.ts';
	import UpdateHistory from '#lib/components/UpdateHistory.svelte';
	let { data, form }: { data: PageData; form: ActionData } = $props();
	const t = $derived(translator(page.data.locale ?? 'en'));

	let output = $state<{ text: string; cls: string }[]>([]);

	function classify(line: string): string {
		if (line.startsWith('$ ') || line.startsWith('──')) return 'cmd';
		if (/✓|erfolgreich|Pulled|Started|Healthy/i.test(line)) return 'ok';
		if (/error|failed|fehlgeschlagen|Rollback|unhealthy|Instabil|denied/i.test(line)) return 'err';
		if (/warn/i.test(line)) return 'warn';
		if (line.startsWith('  …') || line.startsWith('…') || line.startsWith('  ')) return 'dim';
		return '';
	}
	const pushLine = (text: string, cls?: string) => {
		output = [...output, { text, cls: cls ?? classify(text) }];
		if (output.length > 2000) output = output.slice(-1500);
		outputEl?.scrollTo(0, outputEl.scrollHeight);
	};
	let busy = $state<string | null>(null);
	// Auch ein Update, das woanders gestartet wurde (Automatik, Handy), sperrt die Knöpfe
	const locked = $derived(!!busy || data.updating);
	$effect(() => (data.updating && !busy ? watchUpdating([updateKey(data.server.id, 'stack', data.name)], refreshAll) : undefined));
	let logSource = $state<{ container: string; abort: AbortController } | null>(null);
	// svelte-ignore state_referenced_locally — Entwurf: Nachladen darf Getipptes nicht überschreiben
	let editorContent = $state(data.compose?.content ?? '');
	let outputEl = $state<HTMLElement | null>(null);
	// svelte-ignore state_referenced_locally — Startwert, danach aktualisiert das Polling
	let containers = $state(data.containers);
	let sshCopied = $state(false);
	const driftServices = $derived.by(() => {
		try {
			return JSON.parse(data.stack?.driftServicesJson ?? '[]') as string[];
		} catch {
			return [];
		}
	});
	let showDanger = $state(false);
	let envOpen = $state(false);
	let confirmName = $state('');
	// Volumes des Stacks für die Frage beim Löschen; ohne Antwort bleibt sie weg
	let ownVolumes = $state<LeftVolume[]>([]);
	const stackStopped = $derived(
		containers.length === 0 || !containers.some((c) => c.State === 'running' || c.State === 'restarting')
	);
	// Dienste ohne Healthcheck. Docker meldet für sie kein Urteil, das
	// Stabilisierungsfenster nach einem Update kann deshalb nur feststellen, dass
	// sie nicht abgestürzt sind — ein schwächerer Nachweis als „healthy".
	const withoutHealthcheck = $derived(
		containers
			.filter((c) => c.State === 'running' && !c.Health)
			.map((c) => c.Service || c.Name)
	);
	$effect(() => {
		if (!showDanger || !stackStopped) return;
		fetch(`/api/leftovers/${data.server.id}?volumesOf=${encodeURIComponent(data.name)}`)
			.then(async (r) => (ownVolumes = r.ok ? await r.json() : []))
			.catch(() => {});
	});
	let stats = $state<Record<string, { cpu: string; mem: string }>>({});

	// Live-Polling: ps + stats alle 5s — aber nur, solange jemand hinsieht.
	// Jeder Tick kostet auf dem Zielserver ein `compose ps` und ein
	// `docker stats` über ALLE Container. Ein vergessener Tab (anderer Rechner,
	// Hintergrund, Bildschirmsperre ohne Sperre des Browsers) erzeugte so rund
	// 17.000 Anfragen am Tag, ohne dass irgendwer die Zahlen las.
	const POLL_MS = 5_000;
	const MAX_BACKOFF_MS = 60_000;
	const IDLE_MS = 10 * 60_000; // ohne Bedienung: Live-Anzeige anhalten
	let livePaused = $state(false);
	// Halter statt loser Variable: Die echte Funktion entsteht erst im Effect,
	// der Knopf muss immer die aktuelle aufrufen.
	const live = { resume: () => {} };

	$effect(() => {
		containers = data.containers;
		if (data.agentOffline) return;

		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let delay = POLL_MS;
		let lastActivity = Date.now();

		const schedule = (ms: number) => {
			clearTimeout(timer);
			if (!stopped) timer = setTimeout(tick, ms);
		};

		// setTimeout-Kette statt setInterval: Ein langsamer Agent kann sonst
		// mehrere Anfragen gleichzeitig offen haben, die sich gegenseitig stauen.
		const tick = async () => {
			if (stopped || document.hidden) return; // Sichtbarwerden startet neu
			if (Date.now() - lastActivity > IDLE_MS) {
				livePaused = true;
				return;
			}
			try {
				const res = await fetch(`/api/agent/${data.server.id}/${encodeURIComponent(data.name)}/status`);
				if (stopped) return;
				if (!res.ok) throw new Error(String(res.status));
				const body = await res.json();
				containers = body.containers;
				const map: Record<string, { cpu: string; mem: string }> = {};
				for (const st of body.stats) map[st.Name] = { cpu: st.CPUPerc, mem: st.MemUsage };
				stats = map;
				delay = POLL_MS;
			} catch {
				// Agent weg oder überlastet: nicht im Fünf-Sekunden-Takt nachhaken
				delay = Math.min(delay * 2, MAX_BACKOFF_MS);
			}
			schedule(delay);
		};

		live.resume = () => {
			lastActivity = Date.now();
			if (livePaused) {
				livePaused = false;
				delay = POLL_MS;
				schedule(0);
			}
		};

		const onVisibility = () => {
			if (document.hidden) {
				clearTimeout(timer);
			} else {
				// Zurück im Tab gilt als Bedienung — sofort frische Werte
				live.resume();
				if (!livePaused) schedule(0);
			}
		};
		const onActivity = () => {
			lastActivity = Date.now();
		};

		document.addEventListener('visibilitychange', onVisibility);
		const activityEvents = ['pointerdown', 'keydown', 'scroll', 'focus'] as const;
		for (const ev of activityEvents) window.addEventListener(ev, onActivity, { passive: true });

		tick();
		return () => {
			stopped = true;
			clearTimeout(timer);
			document.removeEventListener('visibilitychange', onVisibility);
			for (const ev of activityEvents) window.removeEventListener(ev, onActivity);
		};
	});

	$effect(() => {
		if (data.compose && !busy) editorContent = data.compose.content;
	});

	// SSE aus einem fetch-Stream lesen (POST → kein EventSource möglich).
	// Liefert pro Block Event-Name (default 'message') + Datenzeile.
	async function readSse(res: Response, onEvent: (event: string, data: string) => void) {
		const reader = res.body!.getReader();
		const decoder = new TextDecoder();
		let buf = '';
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buf += decoder.decode(value, { stream: true });
			const parts = buf.split('\n\n');
			buf = parts.pop() ?? '';
			for (const part of parts) {
				let event = 'message';
				for (const line of part.split('\n')) {
					if (line.startsWith('event: ')) event = line.slice(7).trim();
					else if (line.startsWith('data: ')) onEvent(event, line.slice(6));
				}
			}
		}
	}

	async function runAction(action: string) {
		if (locked) return;
		busy = action;
		output = [];
		pushLine(action === 'adopt' ? '$ docker compose up -d --force-recreate' : `$ docker compose ${action}`, 'cmd');
		try {
			const res = await fetch(`/api/agent/${data.server.id}/${encodeURIComponent(data.name)}/action/${action}`, {
				method: 'POST'
			});
			if (!res.ok) {
				pushLine(`Fehler: ${res.status} ${await res.text()}`, 'err');
				return;
			}
			await readSse(res, (event, line) => {
				if (event === 'result') {
					try {
						const r = JSON.parse(line);
						if (r.result === 'success') {
							const changed = Object.entries(r.new_digests ?? {}).filter(
								([svc, d]) => (r.old_digests ?? {})[svc] !== d
							).length;
							pushLine(changed > 0 ? `── Ergebnis: Erfolg, ${changed} Service(s) aktualisiert ──` : '── ' + t('stack.updates') + ': ' + t('stack.policySaved') + ' ──', 'ok');
						} else if (r.result === 'rolled_back') {
							pushLine(`── Ergebnis: Rollback aktiv (${r.reason ?? ''}) ──`, 'err');
						} else {
							pushLine(`── Ergebnis: fehlgeschlagen (${r.reason ?? r.stage ?? ''}) ──`, 'err');
						}
					} catch {
						pushLine(line);
					}
				} else if (event === 'exit') {
					pushLine(line === '0' ? '— fertig —' : `— beendet mit Exit ${line} —`, line === '0' ? 'dim' : 'err');
				} else {
					pushLine(line);
				}
			});
		} catch (e) {
			pushLine(`Verbindung abgebrochen: ${e}`, 'err');
		} finally {
			busy = null;
			await refreshAll();
		}
	}

	async function toggleLogs(containerName: string) {
		if (logSource?.container === containerName) {
			logSource.abort.abort();
			logSource = null;
			output = []; // Stoppen klappt die Konsole wieder zu
			return;
		}
		logSource?.abort.abort();
		const abort = new AbortController();
		logSource = { container: containerName, abort };
		output = [];
		pushLine(`── Logs: ${containerName} ──`, 'cmd');
		try {
			const res = await fetch(
				`/api/agent/${data.server.id}/${encodeURIComponent(data.name)}/logs/${encodeURIComponent(containerName)}?tail=200`,
				{ signal: abort.signal }
			);
			if (!res.ok) {
				pushLine(`Fehler: ${res.status}`, 'err');
				return;
			}
			await readSse(res, (event, line) => {
				if (event === 'exit') pushLine('— Log-Stream beendet —', 'dim');
				else pushLine(line, '');
			});
		} catch {
			/* abort ist der Normalfall */
		}
	}

	// Dockers "2.801MiB / 1.828GiB" → "2,8 MiB / 1,83 GiB" (deutsche Lesart, max. 2 Nachkommastellen)
	function fmtSize(raw: string): string {
		return raw.replace(/(\d+(?:\.\d+)?)\s*([KMGT]i?B|B)/g, (_, num, unit) => {
			const n = parseFloat(num);
			const rounded = n >= 100 ? Math.round(n).toString() : n.toFixed(n >= 10 ? 1 : 2);
			return rounded.replace(/\.?0+$/, '').replace('.', ',') + '\u00a0' + unit;
		});
	}

	function fmtCpu(raw: string): string {
		const n = parseFloat(raw);
		if (Number.isNaN(n)) return raw;
		return n.toFixed(n >= 10 ? 0 : 1).replace('.', ',') + '\u00a0%';
	}

	function stateDot(state: string, health?: string): string {
		if (health === 'unhealthy') return 'unhealthy'; // läuft, aber Healthcheck schlägt an
		if (state === 'running') return 'running';
		if (state === 'exited' || state === 'dead') return 'stopped';
		return 'partial';
	}
</script>

<h1>
	{data.name}
	<small style="color: var(--color-text-dim); font-weight: 400;">{t('stack.onServer', { server: data.server.name })}</small>
</h1>
<p style="display: flex; gap: var(--space-3);">
	<a href="/">{t('stack.backToOverview')}</a>
	{#if data.server.sshUrl}
		<a href={data.server.sshUrl} style="margin-left: auto;">{t('stack.openTerminal')}</a>
		<button
			style="width: auto; min-height: 0; padding: 0 var(--space-2); background: transparent; color: var(--color-primary); border: 1px solid var(--color-primary); font-size: 0.8rem;"
			title={t('stack.copySshHint')}
			onclick={() => {
				// ssh://user@host:2222 → „ssh -p 2222 user@host"
				const rest = data.server.sshUrl!.slice(6);
				const m = rest.match(/^(.*?)(?::(\d{1,5}))?$/);
				const cmd = m?.[2] ? `ssh -p ${m[2]} ${m[1]}` : `ssh ${rest}`;
				navigator.clipboard.writeText(cmd);
				sshCopied = true;
				setTimeout(() => (sshCopied = false), 2000);
			}}
		>{sshCopied ? '✓ ' + t('stack.copied') : '⧉'}</button>
	{/if}
</p>

{#if data.agentOffline}
	<div class="alert-error" role="alert">{t('stack.agentOffline')}</div>
{/if}

{#if data.foreignDirs.length > 0}
	<div class="card" style="border-left: 4px solid var(--color-warn);" role="status">
		<strong>{t('stack.foreignTitle', { dir: data.foreignDirs.join(', ') })}</strong>
		{#if data.adopt?.ok}
			<p style="margin: var(--space-1) 0 var(--space-2);">{t('stack.adoptSame')}</p>
			<button disabled={locked} onclick={() => confirm(t('stack.adoptConfirm', { name: data.name })) && runAction('adopt')}>{t('stack.adopt')}</button>
		{:else}
			<p style="margin: var(--space-1) 0 0;">{t('stack.foreignHint')}</p>
			{#if data.adopt?.reasons.length}
				<ul style="margin: var(--space-2) 0 0; padding-left: var(--space-4);">
					{#each data.adopt.reasons as reason (reason)}<li>{reason}</li>{/each}
				</ul>
			{/if}
		{/if}
	</div>
{/if}

{#if data.stack?.drift}
	<div class="card" style="border-left: 4px solid var(--color-warn);" role="status">
		<strong>{t('stack.driftTitle')}</strong>
		{#if driftServices.length > 0}
			<p style="margin: var(--space-1) 0 0;">{t('stack.driftServices', { services: driftServices.join(', ') })}</p>
		{/if}
		<p style="margin: var(--space-1) 0 0; color: var(--color-text-dim);">{t('stack.driftHint')}</p>

		<form method="POST" action="?/driftDetails" {@attach enhance()} style="margin-top: var(--space-2);">
			<button style="width: auto; min-height: 36px; padding: var(--space-1) var(--space-3); background: transparent; color: var(--color-primary); border: 1px solid var(--color-primary);">
				{t('stack.driftWhy')}
			</button>
		</form>

		{#if form?.driftError}<div class="alert-error" role="alert" style="margin-top: var(--space-2);">{form.driftError}</div>{/if}

		{#if form?.driftDebug}
			{const d = $derived(form.driftDebug)}
			<div style="margin-top: var(--space-3); font-size: 0.85rem;">
				<strong>{t('stack.driftDiag')}</strong>
				<dl style="display: grid; grid-template-columns: auto 1fr; gap: var(--space-1) var(--space-3); margin: var(--space-2) 0;">
					<dt style="color: var(--color-text-dim);">{t('stack.driftAgentVersion')}</dt><dd style="margin: 0;"><code>{d.agent_version}</code></dd>
					<dt style="color: var(--color-text-dim);">{t('stack.driftFilesNewer')}</dt>
					<dd style="margin: 0; color: {d.files_newer ? 'var(--color-warn)' : 'var(--color-ok)'};">
						{d.files_newer ? t('stack.driftYes') : t('stack.driftNo')}
					</dd>
					<dt style="color: var(--color-text-dim);">{t('stack.driftNewestFile')}</dt>
					<dd style="margin: 0;">{d.newest_file_mtime ? new Date(d.newest_file_mtime).toLocaleString(page.data.locale ?? 'en') : '—'}</dd>
					<dt style="color: var(--color-text-dim);">{t('stack.driftOldestContainer')}</dt>
					<dd style="margin: 0;">{d.oldest_container ? new Date(d.oldest_container).toLocaleString(page.data.locale ?? 'en') : '—'}</dd>
					{#if d.compose_verdict}
						<dt style="color: var(--color-text-dim);">{t('stack.driftComposeVerdict')}</dt>
						<dd style="margin: 0;">{d.compose_verdict}</dd>
					{/if}
					<dt style="color: var(--color-text-dim);">{t('stack.driftReason')}</dt><dd style="margin: 0;">{d.reason}</dd>
				</dl>

				<table style="width: 100%; border-collapse: collapse; font-family: var(--font-mono); font-size: 0.75rem;">
					<thead>
						<tr style="text-align: left; color: var(--color-text-dim);">
							<th style="padding: var(--space-1) 0;">Service</th>
							<th>{t('stack.driftExpected')}</th>
							<th>{t('stack.driftActual')}</th>
						</tr>
					</thead>
					<tbody>
						{#each Object.keys({ ...d.expected_hashes, ...d.actual_hashes }).sort() as svc (svc)}
							{const exp = $derived(d.expected_hashes[svc] ?? '')}
							{const act = $derived(d.actual_hashes[svc] ?? '')}
							<tr style="border-top: 1px solid var(--color-border); color: {exp && act && exp !== act ? 'var(--color-warn)' : 'inherit'};">
								<td style="padding: var(--space-1) 0;">{svc}</td>
								<td>{exp ? exp.slice(0, 12) : '—'}</td>
								<td>{act ? act.slice(0, 12) : '—'}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	</div>
{/if}

{#if data.compose?.pinned}
	<div class="card" style="border-left: 4px solid var(--color-warn);" role="alert">
		<strong>{t('stack.pinnedTitle')}</strong>
		<p style="margin: var(--space-1) 0 0; color: var(--color-text-dim);">
			{t('stack.pinnedHint', { file: '.dockposer-rollback.yaml' })}
		</p>

		{#if form?.pinError}<div class="alert-error" role="alert">{form.pinError}</div>{/if}
		{#if form?.pinRemoved !== undefined}
			<p role="status" style="color: var(--color-ok);">
				{form.pinRemoved ? t('stack.pinRemoved') : t('stack.pinNone')}
			</p>
		{/if}
		<form method="POST" action="?/removePin" {@attach enhance()} style="margin-top: var(--space-2);">
			<button style="width: auto; min-height: 36px; padding: var(--space-1) var(--space-3); background: transparent; color: var(--color-primary); border: 1px solid var(--color-primary);">
				{t('stack.pinRemove')}
			</button>
		</form>
	</div>
{/if}

{#if data.updating && !busy}
	<p role="status" style="color: var(--color-text-dim);">{t('stack.updating')}</p>
{/if}

<div class="card" style="display: grid; grid-template-columns: 1fr 1fr 1fr; gap: var(--space-2);">
	<button disabled={locked || data.agentOffline || data.foreignDirs.length > 0} onclick={() => runAction('up')}>up -d</button>
	<button disabled={locked || data.agentOffline} onclick={() => runAction('restart')}>restart</button>
	<button
		disabled={locked || data.agentOffline || data.foreignDirs.length > 0}
		style="background: transparent; color: var(--color-crit); border: 1px solid var(--color-crit);"
		onclick={() => confirm(t('stack.confirmDown', { name: data.name })) && runAction('down')}
	>down</button>
</div>

<UpdatesCard
	updates={data.updates}
	lastUpdateCheck={data.lastUpdateCheck}
	stopped={stackStopped}
	healthHint={withoutHealthcheck.length > 0 && containers.length > 0
		? withoutHealthcheck.length === containers.filter((c) => c.State === 'running').length
			? t('stack.noHealthchecksAll')
			: t('stack.noHealthchecksSome', { services: withoutHealthcheck.join(', ') })
		: null}
	agentOffline={data.agentOffline}
	busy={locked || data.foreignDirs.length > 0}
	onRun={() => runAction('update')}
	policy={data.updatePolicy}
	checkError={form?.checkError ?? null}
	policySaved={!!form?.policySaved}
/>

<UpdateHistory history={data.history} />

<StackLeftovers serverId={data.server.id} stack={data.name} paused={locked || data.agentOffline} version={data} />

{#if containers.length > 0}
	<div class="card">
		<strong>{t('stack.services')}</strong>
		{#if livePaused}
			<button
				onclick={() => live.resume()}
				style="display: block; width: 100%; margin-top: var(--space-2); background: transparent; color: var(--color-text-dim); border: 1px dashed var(--color-control);"
			>
				{t('stack.livePaused')}
			</button>
		{/if}
		<ul style="list-style: none; padding: 0; margin: var(--space-2) 0 0;">
			{#each containers as c (c.Name)}
				<li style="padding: var(--space-2) 0; border-top: 1px solid var(--color-border); display: flex; align-items: center; gap: var(--space-2);">
					<span class="dot {stateDot(c.State, c.Health)}"></span>
					<span style="flex: 1;">
						{c.Service}
						<small style="color: var(--color-text-dim); display: block;">
							{c.Status.replace(/\s*\((healthy|unhealthy|health: starting|starting)\)/, '')}{#if c.Health}
								· <span style="color: {c.Health === 'unhealthy' ? 'var(--color-crit)' : c.Health === 'healthy' ? 'var(--color-ok)' : 'var(--color-warn)'}; font-weight: 700;">{c.Health}</span>
							{/if}
						</small>
						{#if stats[c.Name]}
							<small style="color: var(--color-text-dim); display: block;">CPU {fmtCpu(stats[c.Name].cpu)} · RAM {fmtSize(stats[c.Name].mem)}</small>
						{/if}
					</span>
					<button
						style="width: auto; min-height: 36px; padding: var(--space-1) var(--space-3); background: transparent; color: var(--color-primary); border: 1px solid var(--color-primary);"
						onclick={() => toggleLogs(c.Name)}
					>
						{logSource?.container === c.Name ? t('stack.stopLogs') : t('stack.logs')}
					</button>
				</li>
			{/each}
		</ul>
	</div>
{/if}

{#if output.length > 0}
	<div class="term" bind:this={outputEl}>{#each output as line}<span class="term-line {line.cls}">{line.text + '\n'}</span>{/each}</div>
{/if}

{#if data.compose}
	<div class="card">
		<strong>{data.compose.file}</strong>
		{#if data.compose.env_files.length > 0}
			<small style="color: var(--color-text-dim); display: block;">
				{t('stack.envFilesFound', { files: data.compose.env_files.join(', ') })}
			</small>
		{/if}

		<form method="POST" action="?/toggleGit" {@attach enhance()} style="margin: var(--space-2) 0; display: flex; align-items: center; gap: var(--space-2);">
			<button style="width: auto; flex-shrink: 0; white-space: nowrap; min-height: 36px; padding: var(--space-1) var(--space-3); background: transparent; color: {data.gitTracking ? 'var(--color-ok)' : 'var(--color-text-dim)'}; border: 1px solid currentColor;">
				{data.gitTracking ? t('stack.gitOn') : t('stack.gitOff')}
			</button>
			<a href="/settings/git" style="font-size: 0.85rem;">{t('stack.gitSetUp')}</a>
		</form>

		{#if form?.saveError}<div class="alert-error" role="alert" style="margin-top: var(--space-2); white-space: pre-wrap; overflow-wrap: anywhere;">{form.saveError}</div>{/if}
		{#if form?.saved}
			<p role="status" style="color: var(--color-ok);">
				{t('stack.composeSaved', { committed: form.committed ? t('stack.andCommitted') : '' })}
				{#if form.gitError}<span style="color: var(--color-warn);"> {t('stack.gitNote', { msg: form.gitError })}</span>{/if}
			</p>
		{/if}

		<form method="POST" action="?/saveCompose" {@attach enhance(() => async ({ update }) => update({ reset: false }))}>
			<CodeEditor
				name="content"
				bind:value={editorContent}
				fileName={data.compose.file}
				rows={18}
			/>
			<button style="margin-top: var(--space-2);" disabled={data.agentOffline}>{t('stack.saveCompose')}</button>
		</form>
	</div>

	<details class="card" bind:open={envOpen}>
		<summary style="cursor: pointer; min-height: 44px; display: flex; align-items: center;">
			<strong>{t('stack.configFiles')}</strong>
		</summary>

		{#if data.editableFiles.length === 0}
			<p style="color: var(--color-text-dim);">
				{t('stack.noEditableFiles')}
				{#if data.allowedPatterns.length > 0}
					{t('stack.allowedOnServer', { list: data.allowedPatterns.join(', ') })}
				{/if}
				<br />{t('stack.editableHint', { var: 'DOCKPOSER_EDITABLE_FILES' })}
			</p>
		{:else}
			<p style="color: var(--color-text-dim); font-size: 0.85rem;">
				{t('stack.allowed', { list: data.allowedPatterns.join(', '), var: 'DOCKPOSER_EDITABLE_FILES' })}
				<strong>{t('stack.neverCommitted')}</strong>
			</p>

			{#if form?.fileError}<div class="alert-error" role="alert" style="white-space: pre-wrap; overflow-wrap: anywhere;">{form.fileError}</div>{/if}
			{#if form?.fileSaved}
				<p role="status" style="color: var(--color-ok);">
					{t('stack.fileSaved', { file: form.fileName })}
				</p>
			{/if}

			<div style="display: flex; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-3);">
				{#each data.editableFiles as f (f.name)}
					<form method="POST" action="?/loadFile" {@attach enhance()} style="width: auto;">
						<input type="hidden" name="fileName" value={f.name} />
						<button
							style="width: auto; min-height: 36px; padding: var(--space-1) var(--space-3);
								background: {form?.fileName === f.name && form?.fileLoaded ? 'var(--color-primary)' : 'transparent'};
								color: {form?.fileName === f.name && form?.fileLoaded ? 'var(--color-primary-text)' : 'var(--color-primary)'};
								border: 1px solid var(--color-primary);"
							disabled={data.agentOffline}
						>{f.name}{#if f.secrets}&nbsp;🔒{/if}</button>
					</form>
				{/each}
			</div>

			{#if form?.fileLoaded}
				<form method="POST" action="?/saveFile" {@attach enhance(() => async ({ update }) => update({ reset: false }))}>
					<input type="hidden" name="fileName" value={form.fileName} />
					<label for="fileContent"><code>{form.fileName}</code>{#if !form.fileExists} — {t('stack.fileNotYet')}{/if}</label>
					<CodeEditor
						id="fileContent"
						name="fileContent"
						value={form.fileContent ?? ''}
						fileName={form.fileName}
						rows={12}
					/>
					<button style="margin-top: var(--space-2);" disabled={data.agentOffline}>{t('common.save')}</button>
				</form>
			{/if}
		{/if}
	</details>
{/if}

<div class="card" style="margin-top: var(--space-6); border-color: var(--color-border);">
	{#if !showDanger}
		<button
			onclick={() => (showDanger = true)}
			style="background: transparent; color: var(--color-text-dim); border: 1px dashed var(--color-control);"
		>{t('stack.deleteOpen')}</button>
	{:else}
		<strong style="color: var(--color-crit);">{t('stack.deleteTitle')}</strong>
		{#if !stackStopped}
			<p style="color: var(--color-text-dim);">{t('stack.deleteOnlyStopped')}</p>
		{:else}
			<p style="color: var(--color-text-dim);">
				{t('stack.deleteHint', { name: data.name })}
			</p>
			{#if form?.deleteError}<div class="alert-error" role="alert">{form.deleteError}</div>{/if}
			<form method="POST" action="?/deleteStack" {@attach enhance()}>
				<label for="confirmName">{t('stack.deleteConfirmLabel', { name: data.name })}</label>
				<input id="confirmName" name="confirmName" bind:value={confirmName} autocomplete="off" placeholder={data.name} />
				{#if ownVolumes.length}
					<label style="display: flex; align-items: center; gap: var(--space-2); min-height: 44px; margin-bottom: var(--space-2);">
						<input type="checkbox" name="volumes" value={JSON.stringify(ownVolumes.map((v) => v.name))} style="width: auto; min-height: 0; margin: 0; flex-shrink: 0;" />
						<span style="overflow-wrap: anywhere;">{t('left.withStack', {
							names: ownVolumes.map((v) => (v.bytes === null ? v.name : `${v.name} (${formatBytes(v.bytes, page.data.locale ?? 'en')})`)).join(', ')
						})}</span>
					</label>
				{/if}
				<button
					disabled={confirmName !== data.name}
					style="background: var(--color-crit);"
				>{t('stack.deleteConfirmBtn')}</button>
			</form>
		{/if}
		<button onclick={() => (showDanger = false)} style="background: transparent; color: var(--color-text-dim); border: none; margin-top: var(--space-2);">{t('common.cancel')}</button>
	{/if}
</div>
