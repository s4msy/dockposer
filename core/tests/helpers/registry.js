// Wird dem Core per --import vorgeladen: Registry-Anfragen verlassen den
// Rechner nicht, jedes Image hat dort eine neuere Version.
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
	if (!/^https:\/\/registry-1\.docker\.io\//.test(String(url))) return real(url, init);
	return new Response(init?.method === 'HEAD' ? null : '{}', {
		headers: { 'docker-content-digest': 'sha256:' + '2'.repeat(64) }
	});
};
