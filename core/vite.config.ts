import adapter from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte'; // nicht aus kit/vite!
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [
		sveltekit({
			preprocess: vitePreprocess(),
			// Skripte nur aus der Anwendung selbst (Kit ergänzt Nonces). Styles sind
			// nicht eingeschränkt: die Seiten nutzen style-Attribute.
			csp: {
				mode: 'auto',
				directives: {
					'script-src': ['self'],
					'object-src': ['none'],
					'base-uri': ['self'],
					'form-action': ['self'],
					'frame-ancestors': ['none']
				}
			},
			// Port kommt zur Laufzeit aus PORT (Standard 3000), die Origin aus ORIGIN —
			// adapter-node 6 liest beides weiterhin, solange paths.origin leer bleibt.
			adapter: adapter()
		})
	]
});
