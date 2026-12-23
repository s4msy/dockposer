import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isQuiet, parseHhMm } from '../../src/lib/server/alerts/quiet.ts';

const at = (h, m) => new Date(2026, 0, 15, h, m);

test('Uhrzeiten lesen', () => {
	assert.equal(parseHhMm('06:30'), 390);
	for (const bad of ['24:00', '6:60', 'x', '', null]) assert.equal(parseHhMm(bad), null);
});

test('Ruhefenster, auch über Mitternacht', () => {
	const night = { quietFrom: '23:55', quietMinutes: 20 };
	assert.equal(isQuiet(night, at(23, 54)), false);
	assert.equal(isQuiet(night, at(23, 55)), true);
	assert.equal(isQuiet(night, at(0, 14)), true);
	assert.equal(isQuiet(night, at(0, 15)), false);
	assert.equal(isQuiet({}, at(12, 0)), false);
	assert.equal(isQuiet({ mutedUntil: at(13, 0) }, at(12, 0)), true);
});
