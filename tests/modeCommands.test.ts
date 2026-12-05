import assert from 'node:assert/strict';
import { translate, type UiLanguage } from '../src/i18n';
import { createModeCommands, MODE_OPTIONS, type FuriganaMode } from '../src/modeCommands';

const expectedIds = [
	'set-furigana-mode-dictionary',
	'set-furigana-mode-visible',
	'set-furigana-mode-hidden',
];
const expectedNames: Record<UiLanguage, string[]> = {
	ko: ['사전 모드 켜기', '보임 모드 켜기', '숨김 모드 켜기'],
	en: ['Enable dictionary mode', 'Enable visible mode', 'Enable hidden mode'],
	ja: ['辞書モードにする', '表示モードにする', '非表示モードにする'],
};
for (const language of ['ko', 'en', 'ja'] as const) {
	let selected: FuriganaMode = 'visible';
	const commands = createModeCommands((key) => translate(language, key), (mode) => { selected = mode; });
	assert.deepEqual(commands.map(({ command }) => command.id), expectedIds);
	assert.deepEqual(commands.map(({ command }) => command.name), expectedNames[language]);
	for (const mode of MODE_OPTIONS) {
		const command = commands.find(({ command }) => command.id === mode.id)?.command;
		assert(command?.callback);
		for (const prior of MODE_OPTIONS) {
			selected = prior.mode;
			command.callback();
			assert.equal(selected, mode.mode, 'each command selects its own mode regardless of the previous selection');
		}
	}
}
console.log('Direct localized mode commands: passed');
