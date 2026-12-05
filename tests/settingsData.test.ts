import assert from 'node:assert/strict';
import { normalizeRubySize, readStoredSettings } from '../src/settingsData';

assert.equal(normalizeRubySize(0.8), '0.8em', 'legacy numeric size');
assert.equal(normalizeRubySize('0.8em'), '0.8em', 'valid saved CSS size');
assert.equal(normalizeRubySize('12'), '12px');
for (const invalid of [null, undefined, {}, [], true, -1, NaN, '', 'auto']) {
	assert.equal(normalizeRubySize(invalid), null, 'invalid settings must not throw');
}

const settings = { rubySize: '0.8em', mode: 'dictionary', uiLanguage: 'ja' };
assert.deepEqual(await readStoredSettings(async () => settings), settings);
for (const invalid of [null, undefined, [], 42, 'invalid']) {
	assert.deepEqual(await readStoredSettings(async () => invalid), {});
}
const originalWarn = console.warn;
let warnings = 0;
try {
	console.warn = () => { warnings++; };
	assert.deepEqual(await readStoredSettings(async () => {
		throw new Error('simulated file system operation timed out');
	}), {});
	assert.equal(warnings, 1, 'settings read failures are logged rather than blocking load');
} finally {
	console.warn = originalWarn;
}
console.log('settings startup recovery passed');
