export interface LocalDictionaryEntry {
	id: string;
	kanji: Array<{ common: boolean; text: string; tags?: string[] }>;
	kana: Array<{
		common: boolean;
		text: string;
		tags?: string[];
		appliesToKanji: string[];
	}>;
	sense: Array<{
		partOfSpeech: string[];
		appliesToKanji?: string[];
		appliesToKana?: string[];
		gloss: Array<{ lang: string; text: string }>;
	}>;
}

export function isLocalDictionaryEntry(value: unknown): value is LocalDictionaryEntry {
	return typeof value === 'object' && value !== null &&
		'id' in value && typeof value.id === 'string' &&
		'kanji' in value && Array.isArray(value.kanji) &&
		'kana' in value && Array.isArray(value.kana) &&
		'sense' in value && Array.isArray(value.sense);
}
