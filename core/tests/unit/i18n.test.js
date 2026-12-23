import { test } from 'node:test';
import assert from 'node:assert/strict';
import { de } from '../../src/lib/i18n/de.ts';
import { en } from '../../src/lib/i18n/en.ts';

const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test('Deutsch und Englisch haben dieselben Schlüssel', () => {
	assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
});

test('Platzhalter stimmen in beiden Sprachen überein', () => {
	for (const key of Object.keys(de)) assert.deepEqual(placeholders(en[key]), placeholders(de[key]), key);
});
