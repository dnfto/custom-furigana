import { Platform, type Plugin } from 'obsidian';

import { normalizeKana } from './dictionaryCandidates';
import {
	jlptLevelForText,
	jlptReadingForText,
	MAX_JLPT_VOCABULARY_LENGTH,
	type JlptLevel,
} from './jlptLevels';
import { alignKanjiReading } from './readingAlignment';
import { ensureDataFile } from './remoteData';

export interface AutoRubyMatch {
	start: number;
	end: number;
	base: string;
	reading: string;
	jlptLevel: JlptLevel;
}

interface AutoReadingShard {
	maxLength: number;
	entries: Record<string, string>;
}

interface TextSegment {
	segment: string;
	index: number;
}

const AUTO_SHARD_COUNT = 64;
const MOBILE_CACHE_LIMIT = 12;
const DESKTOP_CACHE_LIMIT = 32;
const MOBILE_TEXT_CACHE_LIMIT = 160;
const DESKTOP_TEXT_CACHE_LIMIT = 512;
const MOBILE_TEXT_CACHE_CHARACTER_LIMIT = 128_000;
const MOBILE_SHARD_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
const MOBILE_SEGMENT_YIELD_CHARACTERS = 256;
const HAS_KANJI = /\p{Script=Han}/u;
const JAPANESE_RUN =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々〆ヶー]+/gu;

async function decompress(binaryData: ArrayBuffer): Promise<ArrayBuffer> {
	const stream = new Response(binaryData).body;
	if (!stream) throw new Error('Could not read automatic-reading data');
	return new Response(stream.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

function shardIndex(value: string): number {
	const firstCharacter = [...value][0] ?? '';
	let hash = 0x811c9dc5;
	for (let index = 0; index < firstCharacter.length; index += 1) {
		hash ^= firstCharacter.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0) % AUTO_SHARD_COUNT;
}

function fallbackSegments(text: string): TextSegment[] {
	const segments: TextSegment[] = [];
	// Local regex: concurrent calls must not share a `lastIndex`
	const pattern = new RegExp(JAPANESE_RUN.source, 'gu');
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(text)) !== null) {
		segments.push({ segment: match[0], index: match.index });
	}
	return segments;
}

export function alignAutomaticReading(
	surface: string,
	reading: string,
	offset = 0,
): AutoRubyMatch[] {
	const jlptLevel = jlptLevelForText(surface);
	return alignKanjiReading(surface, normalizeKana(reading)).map((block) => ({
		...block,
		start: offset + block.start,
		end: offset + block.end,
		jlptLevel,
	}));
}

function contextualReading(
	surface: string,
	reading: string,
	followingText: string,
): string | null {
	if (surface !== '来') return reading;

	const followingKana = normalizeKana(followingText);
	if (/^(?:た|て|ま)/u.test(followingKana)) return 'き';
	if (/^(?:な|さ|よ)/u.test(followingKana)) return 'こ';
	if (/^れ/u.test(followingKana)) return 'く';
	return null;
}

export function mergeCompoundAutomaticMatches(
	matches: AutoRubyMatch[],
): AutoRubyMatch[] {
	const sorted = [...matches].sort((left, right) => left.start - right.start);
	const merged: AutoRubyMatch[] = [];

	for (let index = 0; index < sorted.length; index += 1) {
		const first = sorted[index];
		let surface = first.base;
		let surfaceLength = [...first.base].length;
		let best:
			| { endIndex: number; surface: string; reading: string; level: JlptLevel }
			| undefined;

		for (let endIndex = index + 1; endIndex < sorted.length; endIndex += 1) {
			const previous = sorted[endIndex - 1];
			const next = sorted[endIndex];
			if (previous.end !== next.start) break;
			surfaceLength += [...next.base].length;
			if (surfaceLength > MAX_JLPT_VOCABULARY_LENGTH) break;
			surface += next.base;
			const reading = jlptReadingForText(surface);
			if (!reading) continue;
			best = {
				endIndex,
				surface,
				reading,
				level: jlptLevelForText(surface),
			};
		}

		if (!best) {
			merged.push(first);
			continue;
		}

		merged.push({
			start: first.start,
			end: sorted[best.endIndex].end,
			base: best.surface,
			reading: best.reading,
			jlptLevel: best.level,
		});
		index = best.endIndex;
	}

	return merged;
}

export class AutoFuriganaEngine {
	private readonly cache = new Map<number, AutoReadingShard>();
	private readonly pending = new Map<number, Promise<AutoReadingShard>>();
	private readonly wordReadings = new Map<string, string>();
	private readonly textCache = new Map<string, AutoRubyMatch[]>();
	private readonly failedMobileShards = new Map<number, number>();
	private textCacheCharacters = 0;
	private mobileAnnotationTail: Promise<void> = Promise.resolve();
	private annotationGeneration = 0;

	constructor(private readonly plugin: Plugin) {}

	cachedWordReading(word: string): string | null {
		return this.wordReadings.get(word) ?? null;
	}

	annotateText(text: string, offset = 0): Promise<AutoRubyMatch[]> {
		if (!Platform.isMobileApp) return this.annotateTextNow(text, offset);
		const generation = this.annotationGeneration;
		const task = this.mobileAnnotationTail.then(async () => {
			if (generation !== this.annotationGeneration) return [];
			const result = await this.annotateTextNow(text, offset);
			return generation === this.annotationGeneration ? result : [];
		});
		this.mobileAnnotationTail = task.then(
			() => undefined,
			() => undefined,
		);
		return task;
	}

	private async annotateTextNow(
		text: string,
		offset = 0,
	): Promise<AutoRubyMatch[]> {
		if (!text || !HAS_KANJI.test(text)) return [];
		const cacheKey = text;
		const cached = this.textCache.get(cacheKey);
		if (cached) {
			this.textCache.delete(cacheKey);
			this.textCache.set(cacheKey, cached);
			return offset === 0
				? cached
				: cached.map((match) => ({
						...match,
						start: match.start + offset,
						end: match.end + offset,
					}));
		}

		const matches: AutoRubyMatch[] = [];
		for (const segment of this.getSegments(text)) {
			if (!HAS_KANJI.test(segment.segment)) continue;
			matches.push(
				...(await this.annotateSegment(
					segment.segment,
					offset + segment.index,
				)),
			);
		}
		const result = mergeCompoundAutomaticMatches(matches);
		this.rememberText(cacheKey, result, offset);
		return result;
	}

	clear(): void {
		this.cancelPending();
		this.cache.clear();
		this.pending.clear();
		this.textCache.clear();
		this.wordReadings.clear();
		this.failedMobileShards.clear();
		this.textCacheCharacters = 0;
	}

	cancelPending(): void {
		this.annotationGeneration += 1;
	}

	private rememberText(
		cacheKey: string,
		matches: AutoRubyMatch[],
		offset: number,
	): void {
		// Cache relative positions and shift them by `offset` on a hit
		const relative =
			offset === 0
				? matches
				: matches.map((match) => ({
						...match,
						start: match.start - offset,
						end: match.end - offset,
					}));
		if (Platform.isMobileApp && cacheKey.length > 4_096) return;
		if (this.textCache.has(cacheKey)) {
			this.textCache.delete(cacheKey);
		} else {
			this.textCacheCharacters += cacheKey.length;
		}
		this.textCache.set(cacheKey, relative);
		const limit = Platform.isMobileApp
			? MOBILE_TEXT_CACHE_LIMIT
			: DESKTOP_TEXT_CACHE_LIMIT;
		while (
			this.textCache.size > limit ||
			(Platform.isMobileApp &&
				this.textCacheCharacters > MOBILE_TEXT_CACHE_CHARACTER_LIMIT)
		) {
			const oldest = this.textCache.keys().next();
			if (oldest.done) break;
			this.textCache.delete(oldest.value);
			this.textCacheCharacters -= oldest.value.length;
		}
	}

	private getSegments(text: string): TextSegment[] {
		return fallbackSegments(text);
	}

	private async annotateSegment(
		segment: string,
		absoluteStart: number,
	): Promise<AutoRubyMatch[]> {
		const matches: AutoRubyMatch[] = [];
		const characters = [...segment];
		let characterCursor = 0;
		let utf16Cursor = 0;
		let lastYieldCursor = 0;
		while (characterCursor < characters.length) {
			if (
				Platform.isMobileApp &&
				characterCursor - lastYieldCursor >= MOBILE_SEGMENT_YIELD_CHARACTERS
			) {
				await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
				lastYieldCursor = characterCursor;
			}
			const found = await this.lookupLongestPrefix(
				characters,
				characterCursor,
			);
			if (found) {
				const [base, reading] = found;
				const baseCharacterLength = [...base].length;
				const resolvedReading = contextualReading(
					base,
					reading,
					characters
						.slice(
							characterCursor + baseCharacterLength,
							characterCursor + baseCharacterLength + 2,
						)
						.join(''),
				);
				if (resolvedReading) {
					// Reuse recent automatic whole-word lookups for authored ruby.
					// Context-dependent single-kanji 来 must not be cached as an isolated word.
					if (base !== '来' && base.length <= 64) {
						this.wordReadings.delete(base);
						this.wordReadings.set(base, resolvedReading);
						while (this.wordReadings.size > 512) this.wordReadings.delete(this.wordReadings.keys().next().value!);
					}
					matches.push(
						...alignAutomaticReading(
							base,
							resolvedReading,
							absoluteStart + utf16Cursor,
						),
					);
				}
				characterCursor += baseCharacterLength;
				utf16Cursor += base.length;
				continue;
			}
			utf16Cursor += characters[characterCursor]?.length ?? 1;
			characterCursor += 1;
		}
		return matches;
	}

	private async lookupLongestPrefix(
		characters: string[],
		start: number,
	): Promise<[string, string] | null> {
		if (start >= characters.length) return null;
		const vocabularyCharacters = characters.slice(
			start,
			start + MAX_JLPT_VOCABULARY_LENGTH,
		);
		// Multi-character JLPT words win (best quality); single characters are
		// handled by the shard lookup below, see the note there
		for (let length = vocabularyCharacters.length; length > 1; length -= 1) {
			const surface = vocabularyCharacters.slice(0, length).join('');
			const reading = jlptReadingForText(surface);
			if (reading && HAS_KANJI.test(surface)) return [surface, reading];
		}

		const shard = await this.loadShard(shardIndex(characters[start] ?? ''));
		const shardCharacters = characters.slice(start, start + shard.maxLength);
		for (let length = shardCharacters.length; length > 0; length -= 1) {
			const surface = shardCharacters.slice(0, length).join('');
			const reading = shard.entries[surface];
			if (!reading || !HAS_KANJI.test(surface)) continue;

			// Trust the tokenizer dictionary for single characters, except when the
			// JLPT table has the complete version of the same reading (shard 煙 →
			// けむ, JLPT 煙 → けむり).
			const shardReading = normalizeKana(reading);
			const jlptReading = length === 1
				? normalizeKana(jlptReadingForText(surface) ?? '')
				: '';
			if (shardReading && jlptReading.length > shardReading.length && jlptReading.startsWith(shardReading)) {
				return [surface, jlptReading];
			}
			return [surface, reading];
		}
		// A vocabulary entry should not disappear merely because the shard
		// contains no reading for that single kanji.
		const surface = characters[start] ?? '';
		const reading = jlptReadingForText(surface);
		return reading && HAS_KANJI.test(surface) ? [surface, reading] : null;
	}

	private async loadShard(index: number): Promise<AutoReadingShard> {
		const cached = this.cache.get(index);
		if (cached) {
			this.cache.delete(index);
			this.cache.set(index, cached);
			return cached;
		}
		const inFlight = this.pending.get(index);
		if (inFlight) return inFlight;
		const retryAt = this.failedMobileShards.get(index) ?? 0;
		if (Platform.isMobileApp && retryAt > Date.now()) {
			throw new Error('Automatic-reading shard is temporarily unavailable');
		}

		const promise = this.readShard(index);
		this.pending.set(index, promise);
		try {
			const shard = await promise;
			this.cache.set(index, shard);
			const limit = Platform.isMobileApp ? MOBILE_CACHE_LIMIT : DESKTOP_CACHE_LIMIT;
			while (this.cache.size > limit) {
				const oldest = this.cache.keys().next();
				if (oldest.done) break;
				this.cache.delete(oldest.value);
			}
			return shard;
		} catch (error) {
			if (Platform.isMobileApp) {
				this.failedMobileShards.set(
					index,
					Date.now() + MOBILE_SHARD_FAILURE_COOLDOWN_MS,
				);
			}
			throw error;
		} finally {
			this.pending.delete(index);
		}
	}

	private async readShard(index: number): Promise<AutoReadingShard> {
		const relativePath = `auto/auto-${String(index).padStart(2, '0')}.json.gz`;
		await ensureDataFile(this.plugin, relativePath, !Platform.isMobileApp);
		const path = `${this.plugin.manifest.dir}/dict/${relativePath}`;
		const binaryData = await this.plugin.app.vault.adapter.readBinary(path);
		const decompressed = await decompress(binaryData);
		return JSON.parse(new TextDecoder().decode(decompressed)) as AutoReadingShard;
	}
}
