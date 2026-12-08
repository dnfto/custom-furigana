import { COMMON_READINGS } from './commonReadings';
import { normalizeKana } from './dictionaryCandidates';
import { jlptReadingForText } from './jlptLevels';
export function quickReadings(word: string, cachedReading: string | null = null): string[] {
	const readings = new Map<string, string>();
	for (const reading of [
		cachedReading,
		...(Object.prototype.hasOwnProperty.call(COMMON_READINGS, word) ? COMMON_READINGS[word] : []),
		jlptReadingForText(word),
	]) {
		if (reading) readings.set(normalizeKana(reading), normalizeKana(reading));
	}
	return [...readings.values()].slice(0, 8);
}
