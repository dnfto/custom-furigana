import { isLocalDictionaryEntry, type LocalDictionaryEntry } from './dictionaryTypes';

// This is the cache format used by releases that built a full JMdict index.
// New installations use shards and never create or rebuild this database.
const DB_NAME = 'custom-furigana-jmdict';
const DB_VERSION = 1;
const ENTRIES = 'entries';
const TERMS = 'terms';
const META = 'meta';
const OPEN_TIMEOUT_MS = 3000;

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
	});
}

export class ExistingDictionaryIndex {
	private database: IDBDatabase | null = null;
	private openPromise: Promise<IDBDatabase | null> | null = null;
	private closed = false;

	constructor(
		private readonly dictionaryVersion: string,
		private readonly getFactory: () => IDBFactory | undefined = () => window.indexedDB,
	) {}

	/** null means use a shard; an empty array means a valid index had no match. */
	async lookup(query: string): Promise<LocalDictionaryEntry[] | null> {
		const db = await this.getDatabase();
		if (!db || this.closed) return null;
		try {
			const storedIds: unknown = await requestResult(
				db.transaction(TERMS, 'readonly').objectStore(TERMS).get(query),
			);
			if (storedIds === undefined) return [];
			if (!Array.isArray(storedIds)) return null;
			const ids = storedIds.filter((id): id is string => typeof id === 'string');
			if (ids.length === 0) return [];
			const entries = db.transaction(ENTRIES, 'readonly').objectStore(ENTRIES);
			const results = await Promise.all(ids.map((id) => requestResult<unknown>(entries.get(id))));
			const valid = results.filter(isLocalDictionaryEntry);
			return valid.length ? valid : null;
		} catch {
			this.invalidate();
			return null;
		}
	}

	close(): void {
		this.closed = true;
		this.invalidate();
	}

	private invalidate(): void {
		this.database?.close();
		this.database = null;
		this.openPromise = Promise.resolve(null);
	}

	private getDatabase(): Promise<IDBDatabase | null> {
		if (this.closed) return Promise.resolve(null);
		this.openPromise ??= this.openExisting();
		return this.openPromise;
	}

	private async openExisting(): Promise<IDBDatabase | null> {
		let factory: IDBFactory | undefined;
		try {
			factory = this.getFactory();
		} catch {
			return null;
		}
		if (!factory) return null;
		const db = await new Promise<IDBDatabase | null>((resolve) => {
			let settled = false;
			const finish = (value: IDBDatabase | null) => {
				if (settled) {
					value?.close();
					return;
				}
				settled = true;
				window.clearTimeout(timer);
				resolve(value);
			};
			const timer = window.setTimeout(() => finish(null), OPEN_TIMEOUT_MS);
			try {
				const request = factory.open(DB_NAME, DB_VERSION);
				request.onupgradeneeded = () => {
					// Missing or incompatible cache: abort instead of creating it.
					try { request.transaction?.abort(); } catch { /* already aborted */ }
					finish(null);
				};
				request.onerror = () => finish(null);
				request.onblocked = () => finish(null);
				request.onsuccess = () => finish(request.result);
			} catch {
				finish(null);
			}
		});
		if (!db) return null;
		try {
			if (this.closed || ![ENTRIES, TERMS, META].every((name) => db.objectStoreNames.contains(name))) {
				db.close();
				return null;
			}
			const transaction = db.transaction([META, ENTRIES], 'readonly');
			const [version, count] = await Promise.all([
				requestResult<unknown>(transaction.objectStore(META).get('dictionary-version')),
				requestResult(transaction.objectStore(ENTRIES).count()),
			]);
			if (this.closed || version !== this.dictionaryVersion || count === 0) {
				db.close();
				return null;
			}
			this.database = db;
			db.onversionchange = () => this.invalidate();
			return db;
		} catch {
			db.close();
			return null;
		}
	}
}
