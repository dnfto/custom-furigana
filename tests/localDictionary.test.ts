import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { IDBFactory } from 'fake-indexeddb';
import { Platform, type Plugin } from 'obsidian';
import { LocalDictionary, type LocalDictionaryEntry } from '../src/localDictionary';

const word: LocalDictionaryEntry = {
	id: 'eat',
	kanji: [{ text: '食べる', common: true }],
	kana: [{ text: 'たべる', common: true, appliesToKanji: ['*'] }],
	sense: [{ partOfSpeech: ['verb'], gloss: [{ lang: 'eng', text: 'to eat' }] }],
};
const greeting: LocalDictionaryEntry = {
	id: 'hello', kanji: [], kana: [{ text: 'こんにちは', common: true, appliesToKanji: ['*'] }],
	sense: [{ partOfSpeech: ['expression'], gloss: [{ lang: 'eng', text: 'hello' }] }],
};
const folder = '.obsidian/plugins/custom-furigana/dict/';
const gzip = (payload: unknown) => gzipSync(JSON.stringify(payload));
// These are the shards produced by the release's FNV-1a lookup partition.
const fixtures = new Map([
	['mobile/jmdict-26.json.gz', gzip({ entries: { '食べる': [word] } })],
	['mobile/jmdict-23.json.gz', gzip({ entries: {} })],
	['mobile/jmdict-60.json.gz', gzip({ entries: { 'こんにちは': [greeting] } })],
	['wiktionary-ja-ko-2026-10-01.json.gz', gzip({ entries: { '食べる': { definitions: ['먹다'], partsOfSpeech: ['동사'] } } })],
]);

function setFactory(factory: IDBFactory) {
	Object.defineProperty(globalThis, 'window', {
		value: { indexedDB: factory, setTimeout, clearTimeout },
		configurable: true, writable: true,
	});
}
function makePlugin() {
	const reads: string[] = [];
	const checks: string[] = [];
	let activeTokenizerReads = 0;
	let maxTokenizerReads = 0;
	const plugin = {
		manifest: { id: 'custom-furigana', dir: '.obsidian/plugins/custom-furigana' },
		app: { vault: { adapter: {
			async exists(path: string) {
				checks.push(path);
				const relative = path.replace(folder, '');
				return fixtures.has(relative) || relative.endsWith('.dat.gz');
			},
			async readBinary(path: string) {
				const relative = path.replace(folder, '');
				reads.push(relative);
				assert.notEqual(relative, 'jmdict-eng-3.6.2.json.gz', 'never read the complete dictionary');
				let data = fixtures.get(relative);
				if (!data) {
					assert(relative.endsWith('.dat.gz'), `unexpected dictionary read: ${relative}`);
					activeTokenizerReads++;
					maxTokenizerReads = Math.max(maxTokenizerReads, activeTokenizerReads);
					try {
						data = await readFile(join(process.cwd(), 'node_modules/@patdx/kuromoji/dict', relative));
					} finally { activeTokenizerReads--; }
				}
				return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
			},
		} } },
	} as unknown as Plugin;
	return { plugin, reads, checks, maxTokenizerReads: () => maxTokenizerReads };
}

async function completedIndex(version: string): Promise<IDBFactory> {
	const factory = new IDBFactory();
	await new Promise<void>((resolve, reject) => {
		const request = factory.open('custom-furigana-jmdict', 1);
		request.onupgradeneeded = () => {
			const db = request.result;
			db.createObjectStore('entries', { keyPath: 'id' }).put(word);
			db.createObjectStore('terms').put([word.id], '食べる');
			db.createObjectStore('meta').put(version, 'dictionary-version');
		};
		request.onerror = () => reject(request.error);
		request.onsuccess = () => { request.result.close(); resolve(); };
	});
	return factory;
}

// Both platforms activate without touching disk, the network, or IndexedDB.
for (const mobile of [false, true]) {
	Platform.isMobileApp = mobile;
	const factory = new IDBFactory();
	let opens = 0;
	const originalOpen = factory.open.bind(factory);
	factory.open = (...args) => { opens++; return originalOpen(...args); };
	setFactory(factory);
	const { plugin, reads, checks } = makePlugin();
	const dictionary = new LocalDictionary(plugin);
	dictionary.initialize();
	assert.equal(dictionary.status, 'ready');
	assert.equal(opens, 0);
	assert.deepEqual(reads, []);
	assert.deepEqual(checks, []);
	try {
		const [a, b] = await Promise.all([dictionary.lookup('食べる'), dictionary.lookup('食べる')]);
		assert.deepEqual(a.entries, [word]);
		assert.deepEqual(b.entries, [word]);
		assert.deepEqual(reads, ['mobile/jmdict-26.json.gz']);
		assert.equal(opens, mobile ? 0 : 1);
		assert.deepEqual(await factory.databases(), [], 'missing desktop index is not created');
		assert.deepEqual((await dictionary.lookup('こんにちは')).entries, [greeting]);
		await dictionary.lookup('食べる');
		assert.equal(reads.filter((file) => file === 'mobile/jmdict-26.json.gz').length, 1, 'cache retains two recent shards');
		await dictionary.ensureKoreanDictionary();
		assert.deepEqual(dictionary.lookupKorean('食べる')?.definitions, ['먹다']);
		if (mobile) {
			assert.deepEqual((await dictionary.lookup('食べました')).entries, []);
			assert(!reads.some((file) => file.endsWith('.dat.gz')), 'mobile never loads the tokenizer');
		}
	} finally { dictionary.destroy(); }
}

// Idle preparation reads only the small Korean dictionary and checks one English
// file per pass; neither a hidden app nor startup inflates English shards.
Platform.isMobileApp = true;
setFactory(new IDBFactory());
const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
const visibility = { hidden: true };
Object.defineProperty(globalThis, 'document', { value: visibility, configurable: true });
fixtures.set('mobile/jmdict-00.json.gz', gzip({ entries: {} }));
const prepared = makePlugin();
const preparingDictionary = new LocalDictionary(prepared.plugin);
preparingDictionary.initialize();
const prepareNext = () => (preparingDictionary as unknown as { prepareNext(): Promise<void> }).prepareNext();
try {
	await prepareNext();
	assert.deepEqual(prepared.checks, [], 'hidden app pauses preparation');
	visibility.hidden = false;
	await prepareNext();
	assert.deepEqual(prepared.reads, ['wiktionary-ja-ko-2026-10-01.json.gz']);
	await prepareNext();
	assert(prepared.checks.some(path => path.endsWith('mobile/jmdict-00.json.gz')));
	assert.deepEqual(prepared.reads, ['wiktionary-ja-ko-2026-10-01.json.gz'], 'English preparation does not inflate a shard');
} finally {
	preparingDictionary.destroy();
	if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
	else Reflect.deleteProperty(globalThis, 'document');
}

Platform.isMobileApp = false;
// Existing offline indexes are read only when queried, and stale indexes fall back to a shard.
for (const [version, expectedReads] of [['3.6.2', []], ['3.0.0', ['mobile/jmdict-26.json.gz']]] as const) {
	setFactory(await completedIndex(version));
	const { plugin, reads } = makePlugin();
	const dictionary = new LocalDictionary(plugin);
	dictionary.initialize();
	try {
		assert.deepEqual((await dictionary.lookup('食べる')).entries, [word]);
		assert.deepEqual(reads, expectedReads);
	} finally { dictionary.destroy(); }
}

// The actual packaged tokenizer is used only for a failed exact desktop lookup.
setFactory(new IDBFactory());
const { plugin, reads, maxTokenizerReads } = makePlugin();
const dictionary = new LocalDictionary(plugin);
dictionary.initialize();
try {
	const result = await dictionary.lookup('食べました');
	assert.equal(result.matchedQuery, '食べる');
	assert.deepEqual(result.entries, [word]);
	assert(reads.includes('base.dat.gz'));
	assert.equal(maxTokenizerReads(), 1, 'tokenizer files are loaded sequentially');
	assert(!reads.includes('jmdict-eng-3.6.2.json.gz'));
} finally { dictionary.destroy(); }
console.log('On-demand dictionary activation, shards, legacy index, desktop morphology and mobile behavior: passed');
