/** Small LRU, sharing in-flight requests and serializing expensive shard loads. */
export class MobileDictionaryCache<T> {
	private readonly cache = new Map<number, T>();
	private readonly pending = new Map<number, Promise<T>>();
	private tail = Promise.resolve();
	private disposed = false;

	constructor(private readonly load: (index: number) => Promise<T>, private readonly limit = 2) {}

	get busy(): boolean { return this.pending.size > 0; }

	get(index: number): Promise<T> {
		if (this.disposed) return Promise.reject(new Error('Dictionary stopped'));
		if (this.cache.has(index)) {
			const item = this.cache.get(index)!;
			this.cache.delete(index);
			this.cache.set(index, item);
			return Promise.resolve(item);
		}
		const existing = this.pending.get(index);
		if (existing) return existing;
		const task = this.tail.then(async () => {
			if (this.disposed) throw new Error('Dictionary stopped');
			const item = await this.load(index);
			if (this.disposed) throw new Error('Dictionary stopped');
			this.cache.set(index, item);
			while (this.cache.size > this.limit) this.cache.delete(this.cache.keys().next().value!);
			return item;
		}).finally(() => this.pending.delete(index));
		this.pending.set(index, task);
		this.tail = task.then(() => undefined, () => undefined);
		return task;
	}

	destroy(): void {
		this.disposed = true;
		this.cache.clear();
	}
}
