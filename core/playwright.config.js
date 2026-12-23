import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: 'tests/e2e',
	// Jede Datei startet ihren eigenen Core
	workers: 3,
	timeout: 60_000,
	reporter: [['list']],
	use: {
		// Vorhandenes Chrome/Chromium nutzen statt eines zu laden: CHROME_PATH=/usr/bin/chromium
		launchOptions: { executablePath: process.env.CHROME_PATH || undefined, args: process.env.CHROME_PATH ? ['--no-sandbox'] : [] }
	}
});
