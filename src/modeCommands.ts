import type { Command } from 'obsidian';
import type { TranslationKey } from './i18n';

export type FuriganaMode = 'dictionary' | 'visible' | 'hidden';

export const MODE_OPTIONS = [
	{ mode: 'dictionary', id: 'set-furigana-mode-dictionary', labelKey: 'modeDictionary', nameKey: 'commandModeDictionary', icon: 'book-open' },
	{ mode: 'visible', id: 'set-furigana-mode-visible', labelKey: 'modeVisible', nameKey: 'commandModeVisible', icon: 'eye' },
	{ mode: 'hidden', id: 'set-furigana-mode-hidden', labelKey: 'modeHidden', nameKey: 'commandModeHidden', icon: 'eye-off' },
] as const satisfies ReadonlyArray<{
	mode: FuriganaMode;
	id: string;
	labelKey: TranslationKey;
	nameKey: TranslationKey;
	icon: string;
}>;

export function createModeCommands(
	translate: (key: TranslationKey) => string,
	select: (mode: FuriganaMode) => void | Promise<void>,
): Array<{ nameKey: TranslationKey; command: Command }> {
	return MODE_OPTIONS.map(({ mode, id, nameKey, icon }) => ({
		nameKey,
		command: {
			id,
			name: translate(nameKey),
			icon,
			callback: () => void select(mode),
		},
	}));
}
