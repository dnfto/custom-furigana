import assert from 'node:assert/strict';
import { quickReadings } from '../src/quickReadings';
import { MobileDictionaryCache } from '../src/mobileDictionaryCache';

assert.ok(quickReadings('勢い').includes('いきおい'));
assert.ok(quickReadings('煙').includes('けむり'));
assert.equal(quickReadings('未登録語xyz', 'みとうろくご')[0], 'みとうろくご');
assert.deepEqual(quickReadings('toString'), []);
let active = 0;
let maxActive = 0;
const loads: number[] = [];
const cache = new MobileDictionaryCache(async index => {
	loads.push(index);
	maxActive = Math.max(maxActive, ++active);
	await new Promise(resolve => setTimeout(resolve, 5));
	active--;
	return index;
});
const first = cache.get(1);
assert.equal(cache.get(1), first, 'same shard shares pending request');
await Promise.all([first, cache.get(2), cache.get(3)]);
assert.equal(maxActive, 1, 'shard reads are serialized');
assert.equal(await cache.get(2), 2);
assert.equal(await cache.get(1), 1);
assert.deepEqual(loads, [1, 2, 3, 1], 'two-shard LRU evicts the oldest');
cache.destroy();
await assert.rejects(cache.get(1), /stopped/);
console.log('instant readings and mobile cache regressions passed');
