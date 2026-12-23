// Rechnet alle Paletten aus src/app.css nach WCAG AA nach: Text 4,5:1,
// Bedienelement-Ränder 3:1. Aufruf: npm run check:contrast
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/app.css', import.meta.url), 'utf8');
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = (c) =>
	c
		.map((x) => x / 255)
		.map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4))
		.reduce((sum, x, i) => sum + x * [0.2126, 0.7152, 0.0722][i], 0);
const ratio = (a, b) => {
	const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
};
const mix = (a, b, p) => a.map((x, i) => x * p + b[i] * (1 - p));

const termLines = [...css.matchAll(/\.term-line\.(\w+) \{ color: (#\w{6});/g)];
let failed = 0;
for (const [, theme, body] of css.matchAll(/\[data-theme='([\w-]+)'\]\s*\{([^}]*)\}/g)) {
	const v = Object.fromEntries([...body.matchAll(/--([\w-]+): (#\w{6})/g)].map(([, k, h]) => [k, rgb(h)]));
	const c = (k) => v[`color-${k}`];
	const tint = (k, p) => mix(c(k), c('surface'), p);
	// bg, Karte, Server-Kopf, Zeile unter der Maus
	const grounds = { bg: c('bg'), surface: c('surface'), head: tint('primary', 0.08), hover: tint('primary', 0.06) };
	const checks = [];
	for (const [name, ground] of Object.entries(grounds)) {
		for (const k of ['text', 'text-dim', 'primary', 'ok', 'warn', 'crit']) checks.push([`${k} auf ${name}`, c(k), ground, 4.5]);
		checks.push([`control auf ${name}`, c('control'), ground, 3]);
	}
	checks.push(['Knopftext', c('primary-text'), c('primary'), 4.5]);
	checks.push(['Zähler', c('bg'), c('crit'), 4.5]);
	checks.push(['Fehlerkasten', c('text'), tint('crit', 0.12), 4.5]);
	if (v['term-bg']) {
		checks.push(['Terminal', v['term-text'], v['term-bg'], 4.5]);
		for (const [, name, hex] of termLines) checks.push([`Terminal ${name}`, rgb(hex), v['term-bg'], 4.5]);
	}
	const bad = checks.filter(([, a, b, min]) => ratio(a, b) < min);
	failed += bad.length;
	const lowest = Math.min(...checks.filter((x) => x[3] === 4.5).map(([, a, b]) => ratio(a, b)));
	console.log(`${bad.length ? '✗' : '✓'} ${theme} (${checks.length} Paare, Text ab ${lowest.toFixed(2)}:1)`);
	for (const [name, a, b, min] of bad) console.log(`    ${name}: ${ratio(a, b).toFixed(2)} statt ${min}`);
}
process.exit(failed ? 1 : 0);
