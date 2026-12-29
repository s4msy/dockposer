import { mirrorPodTimer } from '#lib/server/updates/podtimer.ts';
import type { Actions, PageServerLoad } from './$types';
import { error, fail, redirect } from '@sveltejs/kit';
import { db } from '#lib/server/db/index.ts';
import { servers, stacks } from '#lib/server/db/schema.ts';
import { and, eq } from 'drizzle-orm';
import { requireUser } from '#lib/server/guards.ts';
import { isUpdating } from '#lib/server/updates/running.ts';
import { decrypt } from '#lib/server/crypto.ts';
import { translator } from '#lib/i18n/index.ts';
import {
	AgentError,
	deletePod,
	deletePodFile,
	fetchPodFiles,
	fetchPodPs,
	putPodFile,
	fetchAutoUpdateTimer,
	setAutoUpdateTimer,
	type AutoUpdateTimer,
	type AgentContainer
} from '#lib/server/agents/client.ts';
import { checkStackUpdates } from '#lib/server/updates/checker.ts';
import { syncUpdateAlert } from '#lib/server/updates/notify.ts';
import { rememberOwners, removeVolumes, volumesFrom } from '#lib/server/leftovers.ts';
import { loadHistory } from '#lib/server/updates/history.ts';
import type { UpdateEntry } from '#lib/updates.ts';
import type { PodScope } from '#lib/server/agents/client.ts';

// Pod = Quadlet-Ordner im Podman-Pfad des Servers. Dateien bearbeiten (vom
// Agent mit dem Quadlet-Generator geprüft), Pod löschen, Git im eigenen Repo
// des Quadlet-Pfads, Updates: geprüft wie bei Stacks gegen die Registry,
// ausgeführt mit `podman auto-update` plus Stabilisierungsfenster.

const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.(pod|container|network|volume|image|build|env)$/;

async function loadServer(serverId: string) {
	const [server] = await db.select().from(servers).where(eq(servers.id, Number(serverId)));
	if (!server) error(404, 'Server nicht gefunden');
	return server;
}

// ?scope=root → rootful Pod (/etc/containers/systemd), sonst rootless
const scopeOf = (url: URL): PodScope => (url.searchParams.get('scope') === 'root' ? 'root' : 'user');
const kindOf = (scope: PodScope) => (scope === 'root' ? 'podroot' : 'pod') as 'pod' | 'podroot';

const podWhere = (serverId: number, name: string, scope: PodScope) =>
	and(eq(stacks.serverId, serverId), eq(stacks.name, name), eq(stacks.kind, kindOf(scope)));

async function gitFor(serverId: number, name: string, scope: PodScope, message: string) {
	const [row] = await db.select({ gitTracking: stacks.gitTracking }).from(stacks).where(podWhere(serverId, name, scope));
	return row?.gitTracking ? { message } : undefined;
}

export const load: PageServerLoad = async ({ locals, params, url }) => {
	const scope = scopeOf(url);
	requireUser(locals);
	const server = await loadServer(params.server);
	const [pod] = await db.select().from(stacks).where(podWhere(server.id, params.name, scope));
	if (!pod) error(404, 'Pod nicht gefunden');
	const token = decrypt(server.agentTokenEnc);

	let containers: AgentContainer[] = [];
	let files: { name: string; secret: boolean; unit: string | null; content: string | null }[] = [];
	let path = '';
	let agentOffline = false;
	let filesError: string | null = null;
	try {
		containers = await fetchPodPs(server.baseUrl, token, params.name, scope);
	} catch {
		agentOffline = true;
	}
	if (!agentOffline) {
		try {
			const res = await fetchPodFiles(server.baseUrl, token, params.name, scope);
			path = res.path;
			// .env-Inhalte gehen nicht als Beifang an den Browser — nur auf Anforderung
			files = res.files.map((f) => ({ name: f.name, secret: f.secret, unit: f.unit ?? null, content: f.secret ? null : f.content }));
		} catch (e) {
			// 404 bei Agent < 0.6: Bearbeiten gibt es dort noch nicht
			filesError = e instanceof AgentError ? e.message : String(e);
		}
	}

	// Automatische Updates laufen bei Podman über den systemd-Timer des Servers
	let timer: AutoUpdateTimer | null = null;
	if (!agentOffline) timer = await fetchAutoUpdateTimer(server.baseUrl, token, scope).catch(() => null);
	if (timer) await mirrorPodTimer(server.id, scope === 'root' ? 'podroot' : 'pod', timer.enabled);

	let updates: UpdateEntry[] = [];
	try {
		updates = pod.updatesJson ? JSON.parse(pod.updatesJson) : [];
	} catch {
		/* defekter Cache → leerer Feed bis zur nächsten Prüfung */
	}

	return {
		server: { id: server.id, name: server.name, sshUrl: server.sshUrl, podmanVersion: server.podmanVersion },
		name: params.name,
		updating: isUpdating(server.id, kindOf(scope), params.name),
		scope,
		kind: kindOf(scope),
		state: pod.state,
		gitTracking: pod.gitTracking,
		updates,
		lastUpdateCheck: pod.lastUpdateCheck,
		timer,
		history: await loadHistory(pod.id),
		containers,
		files,
		path,
		filesError,
		agentOffline
	};
};

export const actions: Actions = {
	checkUpdates: async ({ locals, params, url }) => {
		requireUser(locals);
		const t = translator(locals.locale);
		const server = await loadServer(params.server);
		const scope = scopeOf(url);
		try {
			const entries = await checkStackUpdates(server, params.name, kindOf(scope));
			// Der Mensch sieht das Ergebnis gerade selbst — nur aufräumen, nicht pushen
			await syncUpdateAlert(server.id, params.name, entries, 'manual', false).catch(() => {});
			return { checked: true };
		} catch (e) {
			return fail(502, { checkError: e instanceof AgentError ? e.message : t('stack.checkFailed') });
		}
	},

	setTimer: async ({ locals, params, request, url }) => {
		requireUser(locals);
		const t = translator(locals.locale);
		const server = await loadServer(params.server);
		const scope = scopeOf(url);
		const enabled = (await request.formData()).get('enabled') === '1';
		try {
			await setAutoUpdateTimer(server.baseUrl, decrypt(server.agentTokenEnc), enabled, scope);
			await mirrorPodTimer(server.id, scope === 'root' ? 'podroot' : 'pod', enabled);
			return { timerSaved: true };
		} catch (e) {
			return fail(502, { checkError: e instanceof AgentError ? e.message : t('stack.unknownError') });
		}
	},

	saveFile: async ({ locals, params, request, url }) => {
		const user = requireUser(locals);
		const t = translator(locals.locale);
		const server = await loadServer(params.server);
		const scope = scopeOf(url);
		const form = await request.formData();
		const fileName = String(form.get('fileName') ?? '').trim();
		// Zeilenenden vereinheitlichen: Textareas schicken CRLF
		const content = String(form.get('content') ?? '').replace(/\r\n/g, '\n');
		if (!FILE_RE.test(fileName)) return fail(400, { fileName, saveError: t('pod.invalidFileName') });
		const isEnv = fileName.endsWith('.env');
		if (!isEnv && !content.trim()) return fail(400, { fileName, saveError: t('stack.emptyFile') });
		try {
			const res = await putPodFile(
				server.baseUrl,
				decrypt(server.agentTokenEnc),
				params.name,
				fileName,
				content,
				// .env ist ohnehin gitignored — kein leerer Commit-Versuch
				isEnv ? undefined : await gitFor(server.id, params.name, scope, `${params.name}/${fileName} geändert via Dockposer (${user.username})`),
				scope
			);
			return {
				saved: true,
				fileName,
				warnings: res.warnings ?? [],
				restartNeeded: res.restart_needed ?? false,
				reloadError: res.reload_error ?? null,
				committed: res.committed ?? false,
				gitError: res.git_error ?? null
			};
		} catch (e) {
			// 422 = Quadlet hat die Datei abgelehnt; Text und Inhalt zurückgeben,
			// damit nichts Getipptes verloren geht
			const msg = e instanceof AgentError ? e.message : t('stack.unknownError');
			return fail(422, { fileName, saveError: msg, content });
		}
	},

	loadFile: async ({ locals, params, request, url }) => {
		requireUser(locals);
		const t = translator(locals.locale);
		const server = await loadServer(params.server);
		const scope = scopeOf(url);
		const fileName = String((await request.formData()).get('fileName') ?? '');
		try {
			const res = await fetchPodFiles(server.baseUrl, decrypt(server.agentTokenEnc), params.name, scope);
			const f = res.files.find((x) => x.name === fileName);
			if (!f) return fail(404, { fileName, saveError: t('pod.fileGone') });
			return { fileName, secretLoaded: true, content: f.content };
		} catch (e) {
			return fail(502, { fileName, saveError: e instanceof AgentError ? e.message : t('stack.loadFailed') });
		}
	},

	deleteFile: async ({ locals, params, request, url }) => {
		const user = requireUser(locals);
		const t = translator(locals.locale);
		const server = await loadServer(params.server);
		const scope = scopeOf(url);
		const fileName = String((await request.formData()).get('fileName') ?? '');
		if (!FILE_RE.test(fileName)) return fail(400, { fileName, saveError: t('pod.invalidFileName') });
		try {
			const res = await deletePodFile(
				server.baseUrl,
				decrypt(server.agentTokenEnc),
				params.name,
				fileName,
				fileName.endsWith('.env')
					? undefined
					: await gitFor(server.id, params.name, scope, `${params.name}/${fileName} gelöscht via Dockposer (${user.username})`),
				scope
			);
			return {
				fileDeleted: fileName,
				warnings: res.warnings ?? [],
				restartNeeded: res.restart_needed ?? false,
				gitError: res.git_error ?? null
			};
		} catch (e) {
			return fail(422, { fileName, saveError: e instanceof AgentError ? e.message : t('stack.unknownError') });
		}
	},

	deletePod: async ({ locals, params, request, url }) => {
		const user = requireUser(locals);
		const t = translator(locals.locale);
		const server = await loadServer(params.server);
		const scope = scopeOf(url);
		const form = await request.formData();
		const confirmName = String(form.get('confirmName') ?? '').trim();
		const volumes = volumesFrom(form);
		if (!volumes) return fail(400, { deleteError: t('stack.unknownError') });
		if (confirmName !== params.name) return fail(400, { deleteError: t('stack.deleteNameMismatch') });
		try {
			// Der Agent prüft selbst live, ob noch etwas läuft (409)
			await rememberOwners(server);
			await deletePod(
				server.baseUrl,
				decrypt(server.agentTokenEnc),
				params.name,
				await gitFor(server.id, params.name, scope, `Pod ${params.name} gelöscht via Dockposer (${user.username})`),
				scope
			);
		} catch (e) {
			return fail(502, { deleteError: e instanceof AgentError ? e.message : t('stack.deleteFailed') });
		}
		await db.delete(stacks).where(podWhere(server.id, params.name, scope));
		if (!(await removeVolumes(server, kindOf(scope), volumes))) redirect(303, '/settings/servers');
		redirect(303, '/');
	},

	toggleGit: async ({ locals, params, url }) => {
		requireUser(locals);
		const server = await loadServer(params.server);
		const scope = scopeOf(url);
		const [row] = await db.select({ gitTracking: stacks.gitTracking }).from(stacks).where(podWhere(server.id, params.name, scope));
		await db.update(stacks).set({ gitTracking: !row?.gitTracking }).where(podWhere(server.id, params.name, scope));
		return { gitToggled: true };
	}
};
