import adapter from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte'; // nicht aus kit/vite!
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [
		sveltekit({
			preprocess: vitePreprocess(),
			// Alles nur aus der Anwendung selbst — sie lädt nichts von fremden Servern.
			// Kit ergänzt Nonces für Skripte; style-Attribute brauchen unsafe-inline.
			csp: {
				mode: 'auto',
				directives: {
					'default-src': ['self'],
					'script-src': ['self'],
					'style-src': ['self', 'unsafe-inline'],
					'img-src': ['self', 'data:'],
					'font-src': ['self', 'data:'],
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
