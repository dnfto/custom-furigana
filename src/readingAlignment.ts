import { normalizeKana } from './dictionaryCandidates';

export interface KanjiReading {
	start: number;
	end: number;
	base: string;
	reading: string;
}

interface KanjiBlock {
	text: string;
	start: number;
	end: number;
	/** Kana that follows this kanji block (for the last block: the okurigana) */
	anchorAfter: string;
}

const KANJI_RUN = /[\p{Script=Han}々〆ヶ]+/gu;

function kanjiBlocks(surface: string): KanjiBlock[] {
	const runs = [...surface.matchAll(new RegExp(KANJI_RUN.source, 'gu'))].map(
		(match) => ({
			text: match[0],
			start: match.index ?? 0,
			end: (match.index ?? 0) + match[0].length,
		}),
	);
	return runs.map((run, index) => ({
		...run,
		anchorAfter: normalizeKana(
			surface.slice(run.end, runs[index + 1]?.start ?? surface.length),
		),
	}));
}

/**
 * Split "surface + full reading" into one reading per kanji block.
 *
 * The previous version located the okurigana anchor with a forward `indexOf`,
 * which breaks as soon as the kana also starts the kanji's own reading:
 * 勢い / いきおい matched on the leading い, produced an empty block reading
 * and the whole word was dropped. This version:
 * 1. matches the trailing okurigana from the end of the reading (endsWith),
 *    so 勢い becomes いきお + い;
 * 2. backtracks over internal kana anchors, so every kanji block keeps at
 *    least one kana and the remaining reading still covers the rest.
 *
 * Returns null when no trustworthy kanji-only split exists. Automatic ruby
 * must then be skipped rather than covering kana with an incomplete reading.
 */
function splitBlockReadings(
	surface: string,
	normalizedReading: string,
	blocks: KanjiBlock[],
): Array<[number, number]> | null {
	if (blocks.length === 0) return null;

	const leadingKana = normalizeKana(surface.slice(0, blocks[0].start));
	let cursor = 0;
	if (leadingKana) {
		if (!normalizedReading.startsWith(leadingKana)) return null;
		cursor = leadingKana.length;
	}

	const readings: Array<[number, number]> = [];
	const failed = new Set<string>();

	const search = (index: number, readingCursor: number): boolean => {
		const key = `${index}:${readingCursor}`;
		if (failed.has(key)) return false;
		const block = blocks[index];
		const isLast = index === blocks.length - 1;

		if (isLast) {
			const anchor = block.anchorAfter;
			if (anchor) {
				if (!normalizedReading.endsWith(anchor)) return false;
				const end = normalizedReading.length - anchor.length;
				if (end <= readingCursor) return false;
				readings[index] = [readingCursor, end];
				return true;
			}
			if (normalizedReading.length <= readingCursor) return false;
			readings[index] = [readingCursor, normalizedReading.length];
			return true;
		}

		const anchor = block.anchorAfter;
		if (!anchor) return false;

		for (
			let at = normalizedReading.indexOf(anchor, readingCursor + 1);
			at >= readingCursor + 1;
			at = normalizedReading.indexOf(anchor, at + 1)
		) {
			// Every remaining kanji block needs at least one kana. Later
			// anchors can only leave less room, so stop rather than rescan.
			if (normalizedReading.length - (at + anchor.length) < blocks.length - index - 1) {
				break;
			}
			readings[index] = [readingCursor, at];
			if (search(index + 1, at + anchor.length)) return true;
		}
		failed.add(key);
		return false;
	};

	if (!search(0, cursor)) return null;
	return readings;
}

/**
 * Resolve both automatic and manually authored readings using the same
 * kanji/okurigana boundaries. Keep the supplied kana script when its offsets
 * can safely be mapped back from the normalized reading.
 */
export function alignKanjiReading(surface: string, reading: string): KanjiReading[] {
	const blocks = kanjiBlocks(surface);
	const normalizedReading = normalizeKana(reading);
	if (!normalizedReading) return [];
	const ranges = splitBlockReadings(surface, normalizedReading, blocks);
	if (!ranges) return [];
	const displayReading = reading.length === normalizedReading.length ? reading : normalizedReading;
	return blocks.map((block, index) => ({
		start: block.start,
		end: block.end,
		base: block.text,
		reading: displayReading.slice(...ranges[index]),
	}));
}

export function annotateWithFurigana(
	original: string,
	dictionaryWord: string,
	reading: string,
): string {
	let mappings = alignKanjiReading(dictionaryWord, reading);
	if (!mappings.length && original === dictionaryWord) {
		// The manual dialog also accepted a reading for a single kanji block
		// without its preceding kana, e.g. お茶 + ちゃ. Preserve that usage
		// while requiring full-word alignment for dictionary/automatic input.
		const blocks = kanjiBlocks(original);
		const first = blocks[0];
		if (blocks.length === 1 && first.start > 0 && first.end === original.length) {
			mappings = [{ start: first.start, end: first.end, base: first.text, reading }];
		}
	}
	const ranges: KanjiReading[] = [];
	let cursor = 0;
	for (const mapping of mappings) {
		// Find equivalent blocks on the original (possibly inflected) surface,
		// not inside ruby inserted for a preceding block.
		const start = original.indexOf(mapping.base, cursor);
		if (start < 0) continue;
		cursor = start + mapping.base.length;
		ranges.push({ ...mapping, start, end: cursor });
	}

	const matches = ranges.length > 0 ? ranges : alignKanjiReading(original, reading);
	if (!matches.length) return `{${original}|${reading}}`;

	let annotated = '';
	cursor = 0;
	for (const match of matches) {
		annotated += original.slice(cursor, match.end) + `{${match.reading}}`;
		cursor = match.end;
	}
	return annotated + original.slice(cursor);
}
