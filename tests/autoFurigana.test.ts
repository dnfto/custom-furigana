import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
	AutoFuriganaEngine,
	alignAutomaticReading,
	mergeCompoundAutomaticMatches,
} from '../src/autoFurigana';
import { annotateWithFurigana } from '../src/readingAlignment';

function split(surface: string, reading: string): string {
	return alignAutomaticReading(surface, reading)
		.map((match) => `${match.base}:${match.reading}`)
		.join('|');
}

// `surface`, `reading` from the dictionary, and the expected kanji-only split.
// Everything here used to come out wrong or empty before the okurigana anchor
// was matched from the end of the reading.
const splitCases: Array<[string, string, string, string]> = [
	['ichidan inflection keeps okurigana outside', '書いて', 'かいて', '書:か'],
	['irregular 来 inflection keeps okurigana outside', '来た', 'きた', '来:き'],
	['okurigana kana also starts the reading', '勢い', 'いきおい', '勢:いきお'],
	['reading repeats the okurigana', '言い訳', 'いいわけ', '言:い|訳:わけ'],
	['kana suffix only', '思いつく', 'おもいつく', '思:おも'],
	['okurigana stays outside the ruby', '煙り', 'けむり', '煙:けむ'],
	['adjective', '厳しい', 'きびしい', '厳:きび'],
	['godan verb', '走る', 'はしる', '走:はし'],
	['godan verb with u', '狂う', 'くるう', '狂:くる'],
	['irregular verb', '拘る', 'かかわる', '拘:かかわ'],
	['i-adjective', '強い', 'つよい', '強:つよ'],
	['kanji run is one block', '迷子', 'まいご', '迷子:まいご'],
	['kanji run is one block', '行方', 'ゆくえ', '行方:ゆくえ'],
	['kanji run is one block', '梅雨', 'つゆ', '梅雨:つゆ'],
	['single kanji', '塊', 'かたまり', '塊:かたまり'],
	['single kanji', '魂', 'たましい', '魂:たましい'],
	['single kanji', '志', 'こころざし', '志:こころざし'],
	['single kanji', '釘', 'くぎ', '釘:くぎ'],
	['single kanji', '躾', 'しつけ', '躾:しつけ'],
	['single kanji', '雷', 'かみなり', '雷:かみなり'],
	['single kanji', '氷', 'こおり', '氷:こおり'],
	['single kanji', '煙', 'けむり', '煙:けむり'],
	['leading kana', 'お金', 'おかね', '金:かね'],
	['internal kana', '売り場', 'うりば', '売:う|場:ば'],
	['internal kana', '追い越す', 'おいこす', '追:お|越:こ'],
];

for (const [name, surface, reading, expected] of splitCases) {
	assert.equal(split(surface, reading), expected, `${name}: ${surface} / ${reading}`);
}

// Kanji-only mode must not stretch an incomplete reading over leading kana.
assert.equal(split('お茶', 'ちゃ'), '', 'unmatched leading kana yields no kanji split');

// Manual dictionary insertion and the automatic engine share the same
// alignment; user-authored kana script and the original inflected text remain.
for (const [surface, dictionaryWord, reading, expected] of [
	['勢い', '勢い', 'いきおい', '勢{いきお}い'],
	['勢い', '勢い', 'イキオイ', '勢{イキオ}い'],
	['言い訳', '言い訳', 'いいわけ', '言{い}い訳{わけ}'],
	['思いつく', '思いつく', 'おもいつく', '思{おも}いつく'],
	['お金', 'お金', 'おかね', 'お金{かね}'],
	['書いて', '書く', 'かく', '書{か}いて'],
	['言い言', '言い言', 'いいこと', '言{い}い言{こと}'],
	['漢字', '漢字', 'カンジ', '漢字{カンジ}'],
	['お茶', 'お茶', 'ちゃ', 'お茶{ちゃ}'],
	['勢い', '勢い', 'とき', '{勢い|とき}'],
]) {
	assert.equal(annotateWithFurigana(surface, dictionaryWord, reading), expected);
}

// Regression for issue #2: test lookup as well as alignment. These small
// fixtures reproduce entries and shard indices from the released data, so
// selecting the wrong source (e.g. 煙 → けむ or 魂 → こん) cannot pass.
const lookupCases: Array<[number, string, string, string]> = [
	[37, '勢い', 'いきおい', '勢:いきお'],
	[20, '煙', 'けむ', '煙:けむり'],
	[20, '煙り', 'けむり', '煙:けむ'],
	[20, '煙る', 'けむる', '煙:けむ'],
	[31, '言い訳', 'いいわけ', '言:い|訳:わけ'],
	[8, '思いつく', 'おもいつく', '思:おも'],
	[54, '迷子', 'まいご', '迷子:まいご'],
	[29, '塊', 'かたまり', '塊:かたまり'],
	[5, '魂', 'たましい', '魂:たましい'],
	[54, '雷', 'かみなり', '雷:かみなり'],
	[54, '氷', 'こおり', '氷:こおり'],
	[22, '志', 'こころざし', '志:こころざし'],
	[39, '釘', 'くぎ', '釘:くぎ'],
	[33, '躾', 'しつけ', '躾:しつけ'],
	[2, '厳しい', 'きびしい', '厳:きび'],
	[5, '狂う', 'くるう', '狂:くる'],
	[39, '拘る', 'かかわる', '拘:かかわ'],
	[54, '強い', 'つよい', '強:つよ'],
	[47, '走る', 'はしる', '走:はし'],
];

type FixtureShard = { maxLength: number; entries: Record<string, string> };
const fixtureShards = new Map<number, FixtureShard>();
for (const [index, surface, reading] of lookupCases) {
	const shard = fixtureShards.get(index) ?? { maxLength: 0, entries: {} };
	shard.maxLength = Math.max(shard.maxLength, [...surface].length);
	shard.entries[surface] = reading;
	fixtureShards.set(index, shard);
}

async function assertLookups(lookupEngine: AutoFuriganaEngine): Promise<void> {
	for (const [, surface, , expected] of lookupCases) {
		const matches = await lookupEngine.annotateText(surface, 10);
		assert.equal(
			matches.map(({ base, reading }) => `${base}:${reading}`).join('|'),
			expected,
			`automatic lookup: ${surface}`,
		);
		for (const match of matches) {
			assert.equal(surface.slice(match.start - 10, match.end - 10), match.base);
		}
	}
}

const fixtureEngine = new AutoFuriganaEngine({} as never);
(fixtureEngine as unknown as { readShard(index: number): Promise<FixtureShard> }).readShard =
	async (index) => fixtureShards.get(index) ?? { maxLength: 0, entries: {} };
await assertLookups(fixtureEngine);

// Also check normalized prefixes and known single-kanji vocabulary missing from
// the shard entirely. This must not replace a distinct shard reading.
const missingEngine = new AutoFuriganaEngine({} as never);
(missingEngine as unknown as { readShard(index: number): Promise<FixtureShard> }).readShard =
	async () => ({ maxLength: 1, entries: { 煙: 'ケム', 魂: 'タマシイ' } });
for (const [surface, expected] of [
	['煙', 'けむり'],
	['魂', 'たましい'],
	['塊', 'かたまり'],
]) {
	assert.equal((await missingEngine.annotateText(surface))[0]?.reading, expected);
}

// Developers can rerun the same cases on the full installed dictionary data:
// CUSTOM_FURIGANA_TEST_PLUGIN_DIR=... npm test
const pluginDir = process.env.CUSTOM_FURIGANA_TEST_PLUGIN_DIR;
if (pluginDir) {
	const realEngine = new AutoFuriganaEngine({
		manifest: { dir: pluginDir, id: 'custom-furigana-test' },
		app: {
			vault: {
				adapter: {
					exists: async (path: string) => existsSync(path),
					readBinary: async (path: string) => {
						const bytes = readFileSync(path);
						return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
					},
				},
			},
		},
	} as never);
	assert.ok(existsSync(join(pluginDir, 'dict', 'auto')));
	await assertLookups(realEngine);
	console.log(`verified actual dictionary shards (${lookupCases.length} issue #2 lookups)`);
}

// The bounded text cache stores relative positions and must safely reuse the
// same reading at any visible-range offset.
const engine = new AutoFuriganaEngine({} as never);
const firstOffset = await engine.annotateText('自分', 100);
const cachedOffset = await engine.annotateText('自分', 4_000);
const cachedAtZero = await engine.annotateText('自分');
assert.deepEqual(
	firstOffset.map(({ start, end, base, reading }) => ({ start, end, base, reading })),
	[{ start: 100, end: 102, base: '自分', reading: 'じぶん' }],
	'initial result uses the requested offset',
);
assert.deepEqual(
	cachedOffset.map(({ start, end, base, reading }) => ({ start, end, base, reading })),
	[{ start: 4_000, end: 4_002, base: '自分', reading: 'じぶん' }],
	'cached result shifts to a later visible range',
);
assert.deepEqual(
	cachedAtZero.map(({ start, end, base, reading }) => ({ start, end, base, reading })),
	[{ start: 0, end: 2, base: '自分', reading: 'じぶん' }],
	'cached result also shifts safely back to zero',
);

// Adjacent matches collapse into the compound the JLPT table knows about.
const merged = mergeCompoundAutomaticMatches([
	{ start: 0, end: 1, base: '大', reading: 'おお', jlptLevel: 'N5' },
	{ start: 1, end: 2, base: '人', reading: 'ひと', jlptLevel: 'N5' },
]);
assert.equal(merged.length, 1, 'adjacent matches merge');
assert.equal(merged[0].base, '大人', 'merged base is the compound');
assert.equal(merged[0].reading, 'おとな', 'merged reading is the compound reading');

// A giant visible line must scale with its length. The former implementation
// copied the entire remaining suffix at every cursor and scanned every adjacent
// match as a possible unbounded compound.
const longText = '自分'.repeat(5_000);
const stressEngine = new AutoFuriganaEngine({} as never);
const stressStarted = performance.now();
const stressMatches = await stressEngine.annotateText(longText);
const stressElapsed = performance.now() - stressStarted;
assert.equal(stressMatches.length, 5_000, 'long input keeps every known word');
assert.equal(stressMatches.at(-1)?.end, longText.length, 'long input offsets stay exact');
assert.ok(
	stressElapsed < 2_000,
	`long automatic reading stays bounded (${stressElapsed.toFixed(1)} ms)`,
);

console.log(
	`automatic reading alignment passed (${splitCases.length} splits, long line ${stressElapsed.toFixed(1)} ms)`,
);
