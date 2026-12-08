import { readFile, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

const [input, output = 'src/commonReadings.ts'] = process.argv.slice(2);
if (!input) throw new Error('Usage: node scripts/build-reading-index.mjs <JMdict.json.gz> [output]');
const dictionary = JSON.parse(gunzipSync(await readFile(input)));
const index = new Map();
for (const entry of dictionary.words ?? []) {
  for (const form of entry.kanji ?? []) {
    if (!form.common || !/\p{Script=Han}/u.test(form.text)) continue;
    const readings = index.get(form.text) ?? new Set();
    for (const kana of entry.kana ?? []) {
      if (kana.appliesToKanji.includes('*') || kana.appliesToKanji.includes(form.text)) readings.add(kana.text);
    }
    if (readings.size) index.set(form.text, readings);
  }
}
const entries = Object.fromEntries([...index].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([word, readings]) => [word, [...readings]]));
await writeFile(output, '/*! @license Common reading index derived from JMdict 3.6.2, Copyright © 2000–2026 Electronic Dictionary Research and Development Group; CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/). Common written forms and applicable readings extracted; source: https://www.edrdg.org/wiki/index.php/JMdict-EDICT_Dictionary_Project */\n' + '// Generated from JMdict 3.6.2 common written forms. See THIRD_PARTY_NOTICES.md.\nexport const COMMON_READINGS: Record<string, string[]> = ' + JSON.stringify(entries) + ';\n');
console.log('Common reading index:', index.size, 'words');
