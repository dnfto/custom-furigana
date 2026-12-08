import { TokenizerBuilder } from '@patdx/kuromoji';
import { Platform, type Plugin } from 'obsidian';

import { isLocalDictionaryEntry, type LocalDictionaryEntry } from './dictionaryTypes';
import { ExistingDictionaryIndex } from './existingDictionaryIndex';
import { MobileDictionaryCache } from './mobileDictionaryCache';
import { ensureDataFile } from './remoteData';

export type { LocalDictionaryEntry } from './dictionaryTypes';
export type DictionaryStatus = 'idle' | 'ready';

type Tokenizer = Awaited<ReturnType<InstanceType<typeof TokenizerBuilder>['build']>>;
type DictionaryShard = Record<string, LocalDictionaryEntry[]>;
type KoreanDictionary = Record<string, { definitions: string[]; partsOfSpeech: string[] }>;

interface LookupResult {
	entries: LocalDictionaryEntry[];
	matchedQuery: string;
}

const DICTIONARY_VERSION = '3.6.2';
const KOREAN_DICTIONARY_FILE = 'wiktionary-ja-ko-2026-10-01.json.gz';
const LOOKUP_SHARD_COUNT = 64;
const MOBILE_FILE_RETRY_DELAY_MS = 750;
const TOKENIZER_IDLE_MS = 120_000;
const TOKENIZER_FILES = [
	'base.dat.gz',
	'cc.dat.gz',
	'check.dat.gz',
	'tid.dat.gz',
	'tid_map.dat.gz',
	'tid_pos.dat.gz',
	'unk.dat.gz',
	'unk_char.dat.gz',
	'unk_compat.dat.gz',
	'unk_invoke.dat.gz',
	'unk_map.dat.gz',
	'unk_pos.dat.gz',
];

function decompressedArrayBuffer(binaryData: ArrayBuffer): Promise<ArrayBuffer> {
	const stream = new Response(binaryData).body;
	if (!stream) throw new Error('Could not read compressed dictionary file');
	return new Response(stream.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

function isFileSystemTimeout(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /file system operation timed out/i.test(message);
}

/** kuromoji requests its files in parallel; serialize inflation to cap peak memory. */
class VaultDictionaryLoader {
	private tail: Promise<void> = Promise.resolve();

	constructor(
		private readonly plugin: Plugin,
		private readonly dataFolder: string,
		private readonly isStopped: () => boolean,
	) {}

	loadArrayBuffer(file: string): Promise<ArrayBuffer> {
		const task = this.tail.then(async () => {
			if (this.isStopped()) throw new Error('Dictionary stopped');
			const binaryData = await this.plugin.app.vault.adapter.readBinary(`${this.dataFolder}/${file}`);
			if (this.isStopped()) throw new Error('Dictionary stopped');
			return decompressedArrayBuffer(binaryData);
		});
		this.tail = task.then(() => undefined, () => undefined);
		return task;
	}
}

export class LocalDictionary {
	status: DictionaryStatus = 'idle';
	readonly isMobileMode = Platform.isMobileApp;

	private stopped = false;
	private readonly existingIndex = new ExistingDictionaryIndex(DICTIONARY_VERSION);
	private tokenizer: Tokenizer | null = null;
	private tokenizerPromise: Promise<Tokenizer | null> | null = null;
	private tokenizerIdleTimer: number | null = null;
	private koreanDictionary: KoreanDictionary = {};
	private koreanDictionaryPromise: Promise<void> | null = null;
	private readonly shardCache = new MobileDictionaryCache<DictionaryShard>(index => this.readShard(index));
	private preparationTimer: number | null = null;
	private preparationIndex = -1;
	private preparing = false;
	private lookupCount = 0;

	constructor(private readonly plugin: Plugin) {}

	get dataFolder(): string {
		return `${this.plugin.manifest.dir}/dict`;
	}

	// Readiness means a lookup can start. No file, network, database or tokenizer
	// work is needed to activate the plugin on either platform.
	initialize(): void {
		if (!this.stopped) {
			this.status = 'ready';
			if (this.isMobileMode) this.schedulePreparation(3000);
		}
	}

	destroy(): void {
		this.stopped = true;
		this.status = 'idle';
		this.existingIndex.close();
		if (this.tokenizerIdleTimer !== null) window.clearTimeout(this.tokenizerIdleTimer);
		this.tokenizerIdleTimer = null;
		this.tokenizer = null;
		this.koreanDictionary = {};
		if (this.preparationTimer !== null) window.clearTimeout(this.preparationTimer);
		this.preparationTimer = null;
		this.shardCache.destroy();
	}

	async lookup(query: string): Promise<LookupResult> {
		this.assertReady();
		this.lookupCount++;
		try {
			return await this.lookupNow(query);
		} finally {
			this.lookupCount--;
		}
	}

	private async lookupNow(query: string): Promise<LookupResult> {
		this.assertReady();
		const entries = await this.lookupExact(query);
		this.assertReady();
		if (entries.length || this.isMobileMode) return { entries, matchedQuery: query };

		const baseForm = await this.getBaseForm(query);
		this.assertReady();
		if (baseForm && baseForm !== query) {
			const baseEntries = await this.lookupExact(baseForm);
			this.assertReady();
			if (baseEntries.length) return { entries: baseEntries, matchedQuery: baseForm };
		}
		return { entries: [], matchedQuery: query };
	}

	private assertReady(): void {
		if (this.stopped || this.status !== 'ready') throw new Error('Dictionary is not ready');
	}

	private async lookupExact(query: string): Promise<LocalDictionaryEntry[]> {
		if (!this.isMobileMode) {
			const entries = await this.existingIndex.lookup(query);
			this.assertReady();
			if (entries !== null) return entries;
		}
		return this.lookupShard(query);
	}

	// Only an explicit, unsuccessful desktop headword lookup needs morphology.
	private ensureTokenizer(): Promise<Tokenizer | null> {
		if (this.isMobileMode || this.stopped) return Promise.resolve(null);
		if (this.tokenizer) return Promise.resolve(this.tokenizer);
		this.tokenizerPromise ??= this.loadTokenizer().catch((error) => {
			if (!this.stopped) console.warn('Custom Furigana tokenizer unavailable', error);
			return null;
		}).finally(() => { this.tokenizerPromise = null; });
		return this.tokenizerPromise;
	}

	private async loadTokenizer(): Promise<Tokenizer | null> {
		for (const file of TOKENIZER_FILES) {
			if (this.stopped) return null;
			await ensureDataFile(this.plugin, file);
		}
		if (this.stopped) return null;
		const tokenizer = await new TokenizerBuilder({
			loader: new VaultDictionaryLoader(this.plugin, this.dataFolder, () => this.stopped),
		}).build();
		if (this.stopped) return null;
		this.tokenizer = tokenizer;
		return tokenizer;
	}

	private async getBaseForm(query: string): Promise<string | null> {
		const tokenizer = await this.ensureTokenizer();
		if (!tokenizer || this.stopped) return null;
		if (this.tokenizerIdleTimer !== null) window.clearTimeout(this.tokenizerIdleTimer);
		this.tokenizerIdleTimer = window.setTimeout(() => {
			this.tokenizer = null;
			this.tokenizerIdleTimer = null;
		}, TOKENIZER_IDLE_MS);
		for (const token of tokenizer.tokenize(query)) {
			const baseForm = token.basic_form;
			if (baseForm && baseForm !== '*' && baseForm !== token.surface_form) return baseForm;
		}
		return null;
	}

	lookupKorean(term: string): { definitions: string[]; partsOfSpeech: string[] } | null {
		const record = this.koreanDictionary[term];
		if (!Array.isArray(record?.definitions) || record.definitions.length === 0) return null;
		return {
			definitions: [...record.definitions],
			partsOfSpeech: [...record.partsOfSpeech],
		};
	}

	ensureKoreanDictionary(): Promise<void> {
		if (this.stopped) return Promise.resolve();
		this.koreanDictionaryPromise ??= this.loadKoreanDictionary().catch((error) => {
			this.koreanDictionaryPromise = null;
			if (!this.stopped) console.warn(
				'Custom Furigana Korean dictionary is temporarily unavailable; continuing with English definitions',
				error,
			);
		});
		return this.koreanDictionaryPromise;
	}

	private async loadKoreanDictionary(): Promise<void> {
		await ensureDataFile(this.plugin, KOREAN_DICTIONARY_FILE);
		if (this.stopped) return;
		const binaryData = await this.readBinaryWithMobileRetry(`${this.dataFolder}/${KOREAN_DICTIONARY_FILE}`);
		const decompressed = await decompressedArrayBuffer(binaryData);
		if (this.stopped) return;
		const payload = JSON.parse(new TextDecoder().decode(decompressed)) as { entries?: KoreanDictionary };
		this.koreanDictionary = payload.entries ?? {};
	}

	private async readBinaryWithMobileRetry(path: string): Promise<ArrayBuffer> {
		try {
			return await this.plugin.app.vault.adapter.readBinary(path);
		} catch (error) {
			if (!this.isMobileMode || !isFileSystemTimeout(error)) throw error;
			await delay(MOBILE_FILE_RETRY_DELAY_MS);
			this.assertReady();
			return this.plugin.app.vault.adapter.readBinary(path);
		}
	}

	private shardIndex(term: string): number {
		let hash = 0x811c9dc5;
		for (let index = 0; index < term.length; index += 1) {
			hash ^= term.charCodeAt(index);
			hash = Math.imul(hash, 0x01000193);
		}
		return (hash >>> 0) % LOOKUP_SHARD_COUNT;
	}

	private async readShard(index: number): Promise<DictionaryShard> {
		this.assertReady();
		const relative = `mobile/jmdict-${String(index).padStart(2, '0')}.json.gz`;
		await ensureDataFile(this.plugin, relative);
		this.assertReady();
		const binaryData = await this.readBinaryWithMobileRetry(`${this.dataFolder}/${relative}`);
		const decompressed = await decompressedArrayBuffer(binaryData);
		this.assertReady();
		const payload = JSON.parse(new TextDecoder().decode(decompressed)) as { entries?: DictionaryShard };
		return payload.entries ?? {};
	}

	/** Prepare files on disk only, without decoding the full English dictionary. */
	private schedulePreparation(ms = 1000): void {
		if (this.stopped || this.preparationIndex >= LOOKUP_SHARD_COUNT || this.preparationTimer !== null) return;
		this.preparationTimer = window.setTimeout(() => {
			this.preparationTimer = null;
			void this.prepareNext();
		}, ms);
	}

	private async prepareNext(): Promise<void> {
		if (this.stopped || this.preparing) return;
		if (document.hidden || this.lookupCount || this.shardCache.busy) {
			this.schedulePreparation();
			return;
		}
		this.preparing = true;
		try {
			if (this.preparationIndex < 0) {
				await this.ensureKoreanDictionary();
			} else {
				const filename = `mobile/jmdict-${String(this.preparationIndex).padStart(2, '0')}.json.gz`;
				await ensureDataFile(this.plugin, filename);
			}
			this.preparationIndex++;
		} catch (error) {
			if (!this.stopped) console.warn('Custom Furigana background dictionary preparation paused', error);
			this.schedulePreparation(60_000);
			return;
		} finally {
			this.preparing = false;
		}
		this.schedulePreparation();
	}

	private async lookupShard(query: string): Promise<LocalDictionaryEntry[]> {
		const shard = await this.shardCache.get(this.shardIndex(query));
		this.assertReady();
		const entries = shard[query];
		return Array.isArray(entries) ? entries.filter(isLocalDictionaryEntry) : [];
	}
}
