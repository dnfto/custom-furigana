import { syntaxTree } from '@codemirror/language';
import { RangeSetBuilder } from '@codemirror/state';
import {
	Decoration,
	type DecorationSet,
	EditorView,
	type PluginValue,
	ViewPlugin,
	type ViewUpdate,
	WidgetType,
} from '@codemirror/view';
import {
	type Command,
	editorLivePreviewField,
	type Editor,
	type EditorPosition,
	Menu,
	Modal,
	Notice,
	Platform,
	Plugin,
	PluginSettingTab,
	Setting,
	type SettingDefinition,
	type SettingDefinitionItem,
} from 'obsidian';

import { AutoFuriganaEngine, type AutoRubyMatch } from './autoFurigana';
import {
	deduplicateDictionaryCandidates,
	uniqueDictionaryStrings,
	type DictionaryCandidate,
} from './dictionaryCandidates';
import { translate, type TranslationKey, type UiLanguage } from './i18n';
import {
	jlptLevelForText,
	jlptReadingForText,
	type JlptLevel,
} from './jlptLevels';
import { LocalDictionary } from './localDictionary';
import { createModeCommands, MODE_OPTIONS, type FuriganaMode } from './modeCommands';
import { annotateWithFurigana } from './readingAlignment';
import { quickReadings } from './quickReadings';
import {
	renderedBlockContainsRawRuby,
	renderedTextParts,
	renderedTextPartsAreCurrent,
	renderedTextRuns,
	type RenderedTextPart,
} from './renderedText';
import {
	automaticRubyBase,
	generatedRubySourceSignature,
	restoreGeneratedRuby,
	unwrapAutomaticRuby,
} from './renderedRuby';

import { normalizeRubySize, readStoredSettings } from './settingsData';

export { annotateWithFurigana } from './readingAlignment';
export { normalizeRubySize } from './settingsData';

type RubySyntax = 'legacy' | 'advanced';
type RubySource = RubySyntax | 'auto';

const JLPT_LEVELS: JlptLevel[] = ['N5', 'N4', 'N3', 'N2', 'N1', 'unlisted'];
const MOBILE_MAX_OBSERVED_READING_ROOTS = 96;
const MOBILE_MAX_PENDING_READING_ROOTS = 48;
const MOBILE_READING_ROOTS_PER_DRAIN = 6;
const DESKTOP_READING_ROOTS_PER_DRAIN = 24;
const MOBILE_AUTHORED_RUBY_LIMIT_PER_ROOT = 400;
const MOBILE_AUTO_RUBY_LIMIT_PER_ROOT = 128;
const MOBILE_LIVE_PREVIEW_AUTO_LIMIT = 256;
const MOBILE_AUTHORED_ROOTS_PER_PASS = 8;
const DEFAULT_LIGHT_AUTO_COLORS: Record<JlptLevel, string> = {
	N5: '#adadad',
	N4: '#84a98b',
	N3: '#ffe1ad',
	N2: '#ffd6d6',
	N1: '#e794a7',
	unlisted: '#7048e8',
};
const DEFAULT_DARK_AUTO_COLORS: Record<JlptLevel, string> = {
	N5: '#adadad',
	N4: '#84a98b',
	N3: '#ffe1ad',
	N2: '#93c0c8',
	N1: '#1971c2',
	unlisted: '#b197fc',
};
const JLPT_LABEL_KEYS: Record<JlptLevel, TranslationKey> = {
	N5: 'jlptN5',
	N4: 'jlptN4',
	N3: 'jlptN3',
	N2: 'jlptN2',
	N1: 'jlptN1',
	unlisted: 'jlptUnlisted',
};

interface FuriganaSettings {
	uiLanguage: UiLanguage;
	mode: FuriganaMode;
	rubySize: string;
	lightRubyColor: string;
	darkRubyColor: string;
	autoLevelEnabled: Record<JlptLevel, boolean>;
	lightAutoColors: Record<JlptLevel, string>;
	darkAutoColors: Record<JlptLevel, string>;
	transitionMs: number;
	livePreview: boolean;
	maxDictionaryResults: number;
}

interface RubyMatch {
	start: number;
	end: number;
	base: string;
	reading: string;
	syntax: RubySource;
	jlptLevel?: JlptLevel;
}

const DEFAULT_SETTINGS: FuriganaSettings = {
	uiLanguage: 'ko',
	mode: 'visible',
	rubySize: '0.55em',
	lightRubyColor: '',
	darkRubyColor: '',
	autoLevelEnabled: {
		N5: true,
		N4: true,
		N3: true,
		N2: true,
		N1: true,
		unlisted: true,
	},
	lightAutoColors: DEFAULT_LIGHT_AUTO_COLORS,
	darkAutoColors: DEFAULT_DARK_AUTO_COLORS,
	transitionMs: 160,
	livePreview: true,
	maxDictionaryResults: 16,
};

function createDefaultSettings(): FuriganaSettings {
	return {
		...DEFAULT_SETTINGS,
		autoLevelEnabled: { ...DEFAULT_SETTINGS.autoLevelEnabled },
		lightAutoColors: { ...DEFAULT_SETTINGS.lightAutoColors },
		darkAutoColors: { ...DEFAULT_SETTINGS.darkAutoColors },
	};
}

function currentAccentHex(): string {
	const value = getComputedStyle(document.body)
		.getPropertyValue('--interactive-accent')
		.trim();
	if (/^#[0-9a-f]{6}$/i.test(value)) return value;
	if (/^#[0-9a-f]{3}$/i.test(value)) {
		return `#${[...value.slice(1)].map((part) => part.repeat(2)).join('')}`;
	}
	const components = value.match(/[\d.]+/g)?.slice(0, 3).map(Number);
	if (components?.length === 3) {
		return `#${components
			.map((component) =>
				Math.max(0, Math.min(255, Math.round(component)))
					.toString(16)
					.padStart(2, '0'),
			)
			.join('')}`;
	}
	return '#7f6df2';
}

const JAPANESE_WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々〆ヶー]+/gu;
const LEGACY_RUBY = /([\p{Script=Han}々〆ヶ]+)\{([^{}|\n]+)\}/gu;
const ADVANCED_RUBY = /\{([^{}|\n]+)\|([^{}\n]+)\}/gu;

function isEscaped(text: string, index: number): boolean {
	let slashCount = 0;
	for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) slashCount += 1;
	return slashCount % 2 === 1;
}

export function extractRuby(
	text: string,
	offset = 0,
	limit = Number.POSITIVE_INFINITY,
): RubyMatch[] {
	const matches: RubyMatch[] = [];

	for (const [syntax, pattern] of [
		['advanced', ADVANCED_RUBY],
		['legacy', LEGACY_RUBY],
	] as const) {
		pattern.lastIndex = 0;
		let syntaxMatches = 0;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(text)) !== null) {
			if (isEscaped(text, match.index)) continue;
			matches.push({
				start: offset + match.index,
				end: offset + pattern.lastIndex,
				base: match[1],
				reading: match[2],
				syntax,
			});
			syntaxMatches += 1;
			if (syntaxMatches >= limit) break;
		}
	}

	matches.sort((a, b) => a.start - b.start || b.end - a.end);
	const result: RubyMatch[] = [];
	let furthestEnd = -1;
	for (const candidate of matches) {
		if (candidate.start < furthestEnd) continue;
		result.push(candidate);
		furthestEnd = candidate.end;
		if (result.length >= limit) break;
	}
	return result;
}

function stripFurigana(text: string): string {
	return text
		.replace(ADVANCED_RUBY, '$1')
		.replace(LEGACY_RUBY, '$1');
}

function createRubyElement(
	match: Pick<RubyMatch, 'base' | 'reading' | 'syntax' | 'jlptLevel'>,
	interactive = true,
): HTMLElement {
	const ruby = createEl('ruby');
	ruby.className = `custom-furigana-ruby ${
		match.syntax === 'auto'
			? 'custom-furigana-auto-ruby'
			: 'custom-furigana-manual-ruby'
	}`;
	ruby.dataset.syntax = match.syntax;
	if (match.jlptLevel) ruby.dataset.jlpt = match.jlptLevel;
	// Only static Reading View markup gets a focusable ruby: a focusable element
	// inside the editor breaks Android touch selection and the IME focus.
	if (interactive) ruby.tabIndex = 0;
	ruby.setAttribute('aria-label', `${match.base}, ${match.reading}`);
	ruby.appendText(match.base);
	ruby.createEl('rt', { text: match.reading });
	return ruby;
}

function replaceRenderedMatches(
	parts: RenderedTextPart[],
	matches: RubyMatch[],
): number {
	let replaced = 0;
	for (const match of [...matches].reverse()) {
		const startPart = parts.find(
			(part) => match.start >= part.start && match.start < part.end,
		);
		const endPart = parts.find(
			(part) => match.end > part.start && match.end <= part.end,
		);
		// Obsidian may invoke postprocessors on a detached render fragment.
		// A detached Text node is valid as long as it still belongs to the
		// same render tree; isConnected is not a prerequisite for DOM Range.
		if (!startPart?.node.parentNode || !endPart?.node.parentNode ||
			startPart.node.getRootNode() !== endPart.node.getRootNode()) continue;

		const range = startPart.node.ownerDocument.createRange();
		range.setStart(startPart.node, match.start - startPart.start);
		range.setEnd(endPart.node, match.end - endPart.start);
		range.deleteContents();
		range.insertNode(createRubyElement(match));
		replaced += 1;
	}
	return replaced;
}
function renderAuthoredRuby(
	root: HTMLElement,
	limit = Number.POSITIVE_INFINITY,
): { rendered: number; truncated: boolean } {
	let rendered = 0;
	for (const nodes of renderedTextRuns(root)) {
		if (rendered >= limit) return { rendered, truncated: true };
		const { parts, text } = renderedTextParts(nodes);
		const remaining = limit - rendered;
		const matches = extractRuby(text, 0, remaining + 1);
		const selected = matches.slice(0, remaining);
		const replaced = replaceRenderedMatches(parts, selected);
		rendered += replaced;
		if (replaced !== selected.length) return { rendered, truncated: true };
		if (selected.length < matches.length) return { rendered, truncated: true };
	}
	return { rendered, truncated: false };
}

function mergeAdjacentAutomaticRuby(root: HTMLElement): void {
	const parents = new Set<ParentNode>();
	for (const ruby of Array.from(
		root.querySelectorAll('ruby.custom-furigana-auto-ruby'),
	)) {
		if (ruby.parentNode) parents.add(ruby.parentNode);
	}

	for (const parent of parents) {
		let node: ChildNode | null = parent.firstChild;
		while (node) {
			const firstBase = automaticRubyBase(node);
			if (!firstBase) {
				node = node.nextSibling;
				continue;
			}

			const sequence: ChildNode[] = [node];
			let surface = firstBase;
			let best: { count: number; base: string; reading: string } | null = null;
			let cursor = node.nextSibling;
			while (cursor) {
				const base = automaticRubyBase(cursor);
				if (!base) break;
				sequence.push(cursor);
				surface += base;
				const reading = jlptReadingForText(surface);
				if (reading) best = { count: sequence.length, base: surface, reading };
				cursor = cursor.nextSibling;
			}

			if (!best || best.count < 2) {
				node = node.nextSibling;
				continue;
			}

			const merged = createRubyElement({
				base: best.base,
				reading: best.reading,
				syntax: 'auto',
				jlptLevel: jlptLevelForText(best.base),
			});
			parent.insertBefore(merged, node);
			for (const item of sequence.slice(0, best.count)) item.remove();
			node = merged.nextSibling;
		}
	}
}

class FuriganaWidget extends WidgetType {
	constructor(
		private readonly match: RubyMatch,
		private readonly plugin: CustomFuriganaPlugin,
	) {
		super();
	}

	eq(other: FuriganaWidget): boolean {
		return (
			this.match.base === other.match.base &&
			this.match.reading === other.match.reading &&
			this.match.syntax === other.match.syntax &&
			this.match.jlptLevel === other.match.jlptLevel &&
			this.plugin.settingsRevision === other.plugin.settingsRevision
		);
	}

	toDOM(view: EditorView): HTMLElement {
		// In the editor the widget is only used for authored ruby, where the
		// `{漢字|よみ}` markup has to be hidden. Automatic ruby renders through
		// `buildDecorations` (mark + attribute) instead.
		const ruby = createRubyElement(this.match, false);
		ruby.classList.add('custom-furigana-editor-ruby');
		// `cmIgnore` makes CodeMirror's DOM text reader skip this node entirely, so
		// a re-parented ruby can never leak its <rt> text into the document.
		(ruby as HTMLElement & { cmIgnore?: boolean }).cmIgnore = true;
		ruby.addEventListener('mousedown', (event) => {
			if (event.button !== 0 || view.composing) return;
			event.preventDefault();
			// Land after the `{` so the caret sits on the base and reveals the markup
			view.dispatch({
				selection: { anchor: this.match.start + 1 },
			});
			view.focus();
		});
		return ruby;
	}

	ignoreEvent(): boolean {
		return false;
	}
}

function isInsideCode(view: EditorView, position: number): boolean {
	let node = syntaxTree(view.state).resolveInner(position, -1);
	while (node) {
		if (/code|math|frontmatter|html/i.test(node.name)) return true;
		if (!node.parent) break;
		node = node.parent;
	}
	return false;
}

function cursorTouchesMatch(view: EditorView, match: RubyMatch): boolean {
	return view.state.selection.ranges.some((range) => {
		if (range.empty) return range.from >= match.start && range.from <= match.end;
		return range.from < match.end && range.to > match.start;
	});
}

function autoMatchToRubyMatch(match: AutoRubyMatch): RubyMatch {
	return {
		...match,
		syntax: 'auto',
	};
}

function overlaps(left: RubyMatch, right: RubyMatch): boolean {
	return left.start < right.end && right.start < left.end;
}

function visibleTextRanges(
	view: EditorView,
): Array<{ from: number; to: number; text: string }> {
	const ranges = new Map<string, { from: number; to: number; text: string }>();
	for (const range of view.visibleRanges) {
		const from = view.state.doc.lineAt(range.from).from;
		const to = view.state.doc.lineAt(range.to).to;
		const key = `${from}:${to}`;
		if (!ranges.has(key)) {
			ranges.set(key, { from, to, text: view.state.doc.sliceString(from, to) });
		}
	}
	return [...ranges.values()];
}

function isEditableCodeMirrorContent(root: HTMLElement): boolean {
	return Boolean(
		root.closest('.cm-content') &&
			!root.closest('[contenteditable="false"]'),
	);
}

const READING_ROOT_FALLBACK_SELECTOR =
	'p, li, dt, dd, blockquote, h1, h2, h3, h4, h5, h6, td, th, pre';

function hasRenderedBlockClass(element: HTMLElement): boolean {
	return Array.from(element.classList).some((name) => name.startsWith('el-'));
}

/** Collapse inline mutation targets back to one stable Obsidian render block. */
function canonicalReadingRoot(root: HTMLElement): HTMLElement {
	let current: HTMLElement | null = root;
	let semanticBlock: HTMLElement | null = null;
	while (current && !current.matches('.markdown-preview-view')) {
		if (hasRenderedBlockClass(current)) return current;
		if (!semanticBlock && current.matches(READING_ROOT_FALLBACK_SELECTOR)) {
			semanticBlock = current;
		}
		current = current.parentElement;
	}
	return semanticBlock ?? root;
}

function isNearReadingViewport(root: HTMLElement): boolean {
	if (root.getClientRects().length === 0) return false;
	const rect = root.getBoundingClientRect();
	const viewportHeight =
		window.innerHeight || document.documentElement.clientHeight || 1;
	return rect.bottom >= -viewportHeight && rect.top <= viewportHeight * 2;
}

function mobileViewportReadingRoots(preview: HTMLElement): HTMLElement[] {
	if (!preview.isConnected || preview.getClientRects().length === 0) return [];
	// Obsidian mounts only the rendered sections. Enumerate those actual
	// blocks, including short paragraphs and list items between sample points.
	const roots = new Set<HTMLElement>();
	for (const block of renderedBlockRoots(preview)) {
		const root = canonicalReadingRoot(block);
		if (root === preview || !preview.contains(root) || isEditableCodeMirrorContent(root)) continue;
		if (isNearReadingViewport(root)) roots.add(root);
	}
	return [...roots];
}

function isBroadRenderedContainer(root: HTMLElement): boolean {
	if (hasRenderedBlockClass(root)) return false;
	return (
		root.matches(
			'.markdown-preview-view, .markdown-preview-sizer, .markdown-preview-section',
		) || root.childElementCount > 24
	);
}

function renderedBlockRoots(root: HTMLElement): HTMLElement[] {
	const splitContainer = (element: HTMLElement): HTMLElement[] => {
		const children = Array.from(element.children).filter(
			(child): child is HTMLElement => child.instanceOf(HTMLElement),
		);
		if (children.length === 0) return [element];

		if (
			element.matches(
				'.markdown-preview-view, .markdown-preview-sizer, .markdown-preview-section',
			)
		) {
			return children.flatMap(splitContainer);
		}
		const renderedContainers = children.filter((child) =>
			child.matches('.markdown-preview-sizer, .markdown-preview-section'),
		);
		if (renderedContainers.length > 0) {
			return renderedContainers.flatMap(splitContainer);
		}

		const renderedBlocks = children.filter(hasRenderedBlockClass);
		return renderedBlocks.length > 0 ? renderedBlocks : [element];
	};

	return splitContainer(root);
}

/**
 * Automatic ruby in the editor: **the document text is never replaced**.
 * A mark decoration wraps the original text and keeps the reading in a
 * `data-cf-rt` attribute, which CSS renders above the kanji through `::after`.
 *
 * Why not a `Decoration.replace` widget:
 * - the document text stays real text, so CodeMirror's DOM reader can never
 *   read a kana that is not in the document — the source cannot be polluted;
 * - nothing is hidden, so touch selection anchors and handles behave natively;
 * - the decoration only changes attributes, never structure, so it does not
 *   interrupt an IME composition.
 */
const AUTO_RUBY_MARK_CLASS = 'custom-furigana-editor-auto';

function buildDecorations(
	view: EditorView,
	plugin: CustomFuriganaPlugin,
	automaticMatches: RubyMatch[] = [],
): DecorationSet {
	if (!plugin.settings.livePreview) return Decoration.none;
	if (!view.state.field(editorLivePreviewField, false)) return Decoration.none;

	const builder = new RangeSetBuilder<Decoration>();
	const collected = new Map<string, RubyMatch>();

	for (const range of visibleTextRanges(view)) {
		const { from, text } = range;
		for (const match of extractRuby(text, from)) {
			collected.set(`${match.start}:${match.end}`, match);
		}
	}
	const manualMatches = [...collected.values()];
	if (plugin.settings.mode === 'dictionary') {
		for (const match of automaticMatches) {
			if (!match.jlptLevel || !plugin.settings.autoLevelEnabled[match.jlptLevel]) {
				continue;
			}
			// Positions come from an earlier document state: drop anything whose
			// underlying text changed in the meantime.
			if (view.state.doc.sliceString(match.start, match.end) !== match.base) continue;
			if (manualMatches.some((manual) => overlaps(manual, match))) continue;
			collected.set(`${match.start}:${match.end}`, match);
		}
	}

	const sorted = [...collected.values()].sort(
		(a, b) => a.start - b.start || b.end - a.end,
	);
	let previousEnd = -1;
	for (const match of sorted) {
		if (match.start < previousEnd) continue;
		if (isInsideCode(view, match.start)) continue;
		if (match.syntax === 'auto') {
			builder.add(
				match.start,
				match.end,
				Decoration.mark({
					class: `custom-furigana-ruby custom-furigana-auto-ruby ${AUTO_RUBY_MARK_CLASS}`,
					attributes: {
						'data-cf-rt': match.reading,
						'data-jlpt': match.jlptLevel ?? 'unlisted',
						// Reserve horizontal room when the reading is wider than the base
						// (e.g. 塊 / かたまり), otherwise neighbouring readings collide.
						// Only the counts reach CSS; no text is added to the document.
						style: `--cf-rt-chars:${[...match.reading].length};--cf-base-chars:${[...match.base].length}`,
					},
				}),
			);
		} else {
			// Authored ruby is real markup in the note, so hide the braces to show it
			if (view.hasFocus && cursorTouchesMatch(view, match)) continue;
			builder.add(
				match.start,
				match.end,
				Decoration.replace({
					widget: new FuriganaWidget(match, plugin),
					inclusive: false,
				}),
			);
		}
		previousEnd = match.end;
	}

	return builder.finish();
}

/** Wait for typing to settle before hitting the dictionary shards again */
const AUTOMATIC_REFRESH_DELAY_MS = 180;

function sameMatches(left: RubyMatch[], right: RubyMatch[]): boolean {
	if (left.length !== right.length) return false;
	return left.every((match, index) => {
		const other = right[index];
		return (
			match.start === other.start &&
			match.end === other.end &&
			match.reading === other.reading &&
			match.base === other.base
		);
	});
}

function createLivePreviewExtension(plugin: CustomFuriganaPlugin) {
	return ViewPlugin.fromClass(
		class implements PluginValue {
			decorations: DecorationSet = Decoration.none;
			private revision = -1;
			private livePreview = false;
			private renderingEpoch = -1;
			private timer: number | null = null;
			private composing = false;
			private destroyed = false;
			private automaticGeneration = 0;
			private automaticRefreshInProgress = false;
			private automaticRerunRequested = false;
			private appliedAutomatic: RubyMatch[] = [];
			private hasManualRuby = false;

			constructor(view: EditorView) {
				this.rebuild(view);
			}

			update(update: ViewUpdate): void {
				const view = update.view;

				// ---------- IME composition ----------
				// While a composition is active, any structural change to the editor
				// DOM makes Android WebView commit the preedit early (typing `k` yields
				// か instead of letting かみなり build up). So: no rebuild and no dispatch
				// during composition; do one catch-up rebuild once it ends.
				if (view.composing) {
					this.composing = true;
					return;
				}
				if (this.composing) {
					this.composing = false;
					this.rebuild(view);
					return;
				}

				if (update.docChanged) this.mapAutomatic(update);

				const manualSelectionChange =
					update.selectionSet && this.hasManualRuby;
				if (
					update.docChanged ||
					manualSelectionChange ||
					update.viewportChanged ||
					update.focusChanged ||
					this.livePreview !== Boolean(view.state.field(editorLivePreviewField, false)) ||
					this.revision !== plugin.settingsRevision ||
					this.renderingEpoch !== plugin.captureRenderingEpoch()
				) {
					this.rebuild(view);
				}
			}

			destroy(): void {
				this.destroyed = true;
				this.automaticGeneration += 1;
				this.automaticRerunRequested = false;
				this.clearTimer();
			}

			private clearTimer(): void {
				if (this.timer !== null) {
					window.clearTimeout(this.timer);
					this.timer = null;
				}
			}

			/** Map known matches through the change so typing does not flash the ruby */
			private mapAutomatic(update: ViewUpdate): void {
				if (this.appliedAutomatic.length === 0) return;
				const mapped: RubyMatch[] = [];
				for (const match of this.appliedAutomatic) {
					const start = update.changes.mapPos(match.start, 1);
					const end = update.changes.mapPos(match.end, -1);
					if (end > start) mapped.push({ ...match, start, end });
				}
				this.appliedAutomatic = mapped;
			}

			private rebuild(view: EditorView): void {
				this.revision = plugin.settingsRevision;
				this.livePreview = Boolean(view.state.field(editorLivePreviewField, false));
				if (!this.livePreview) this.appliedAutomatic = [];
				this.renderingEpoch = plugin.captureRenderingEpoch();
				this.decorations = buildDecorations(
					view,
					plugin,
					this.appliedAutomatic,
				);
				// Only authored ruby depends on the selection (it reveals the markup)
				this.hasManualRuby = this.containsManualRuby(view);
				this.scheduleAutomatic(view);
			}

			private containsManualRuby(view: EditorView): boolean {
				for (const range of visibleTextRanges(view)) {
					if (extractRuby(range.text, range.from, 1).length > 0) return true;
				}
				return false;
			}

			private scheduleAutomatic(view: EditorView): void {
				const generation = ++this.automaticGeneration;
				const renderingEpoch = plugin.captureRenderingEpoch();
				this.clearTimer();
				if (
					plugin.settings.mode !== 'dictionary' ||
					!this.livePreview ||
					!plugin.settings.livePreview ||
					(Platform.isMobileApp &&
						!view.dom.closest('.workspace-leaf.mod-active'))
				) {
					this.automaticRerunRequested = false;
					return;
				}
				this.timer = window.setTimeout(() => {
					this.timer = null;
					void this.refreshAutomatic(view, generation, renderingEpoch);
				}, AUTOMATIC_REFRESH_DELAY_MS);
			}

			private async refreshAutomatic(
				view: EditorView,
				generation: number,
				renderingEpoch: number,
			): Promise<void> {
				if (
					generation !== this.automaticGeneration ||
					this.destroyed ||
					!plugin.isRenderingEpochCurrent(renderingEpoch) ||
					(Platform.isMobileApp &&
						!view.dom.closest('.workspace-leaf.mod-active'))
				) {
					return;
				}
				if (this.automaticRefreshInProgress) {
					this.automaticRerunRequested = true;
					return;
				}
				this.automaticRefreshInProgress = true;
				try {
					await this.performAutomaticRefresh(
						view,
						generation,
						renderingEpoch,
					);
				} finally {
					this.automaticRefreshInProgress = false;
					if (this.automaticRerunRequested && !this.destroyed) {
						this.automaticRerunRequested = false;
						this.scheduleAutomatic(view);
					}
				}
			}

			private async performAutomaticRefresh(
				view: EditorView,
				generation: number,
				renderingEpoch: number,
			): Promise<void> {
				if (this.composing || view.composing) {
					// Composition still running; the post-composition rebuild reschedules
					return;
				}
				const revision = plugin.settingsRevision;
				let results: RubyMatch[] = [];
				try {
					// Keep mobile dictionary reads/decompression single-flight. A newer
					// generation is checked between ranges and becomes the only rerun.
					for (const range of visibleTextRanges(view)) {
						if (
							generation !== this.automaticGeneration ||
							this.destroyed ||
							!plugin.isRenderingEpochCurrent(renderingEpoch) ||
							(Platform.isMobileApp &&
								!view.dom.closest('.workspace-leaf.mod-active'))
						) {
							return;
						}
						const matches = await plugin.autoFurigana.annotateText(
							range.text,
							range.from,
						);
						if (
							!plugin.isRenderingEpochCurrent(renderingEpoch) ||
							(Platform.isMobileApp &&
								!view.dom.closest('.workspace-leaf.mod-active'))
						) {
							return;
						}
						const remaining = Platform.isMobileApp
							? MOBILE_LIVE_PREVIEW_AUTO_LIMIT - results.length
							: Number.POSITIVE_INFINITY;
						results.push(
							...matches.slice(0, remaining).map(autoMatchToRubyMatch),
						);
						if (
							Platform.isMobileApp &&
							results.length >= MOBILE_LIVE_PREVIEW_AUTO_LIMIT
						) {
							break;
						}
					}
				} catch (error) {
					console.warn('Custom Furigana automatic reading failed', error);
					return;
				}
				if (
					generation !== this.automaticGeneration ||
					revision !== plugin.settingsRevision ||
					this.destroyed ||
					!plugin.isRenderingEpochCurrent(renderingEpoch) ||
					(Platform.isMobileApp &&
						!view.dom.closest('.workspace-leaf.mod-active'))
				) {
					return;
				}
				if (view.composing) {
					this.scheduleAutomatic(view);
					return;
				}

				results.sort((left, right) => left.start - right.start);
				if (sameMatches(this.appliedAutomatic, results)) return;
				if (generation !== this.automaticGeneration || this.destroyed) return;
				this.appliedAutomatic = results;
				this.decorations = buildDecorations(view, plugin, results);
				// Empty transaction: makes the view re-read this plugin's decorations
				// without touching the document.
				view.dispatch({});
			}
		},
		{ decorations: (value) => value.decorations },
	);
}

function selectionIsCurrent(editor: Editor, word: string, from: EditorPosition, to: EditorPosition): boolean {
	const currentFrom = editor.getCursor('from');
	const currentTo = editor.getCursor('to');
	return currentFrom.line === from.line && currentFrom.ch === from.ch &&
		currentTo.line === to.line && currentTo.ch === to.ch && editor.getSelection() === word;
}

class FuriganaInputModal extends Modal {
	private reading = '';
	private readonly from: EditorPosition;
	private readonly to: EditorPosition;

	constructor(
		private readonly plugin: CustomFuriganaPlugin,
		private readonly editor: Editor,
		private readonly selection: string,
	) {
		super(plugin.app);
		this.from = editor.getCursor('from');
		this.to = editor.getCursor('to');
	}

	onOpen(): void {
		this.setTitle(this.plugin.t('manualTitle'));
		this.contentEl.createEl('p', {
			cls: 'custom-furigana-modal-source',
			text: this.selection,
		});

		new Setting(this.contentEl)
			.setName(this.plugin.t('reading'))
			.setDesc(this.plugin.t('readingDesc'))
			.addText((text) => {
				text.setPlaceholder(this.plugin.t('readingPlaceholder'));
				text.inputEl.addEventListener('input', () => {
					this.reading = text.getValue().trim();
				});
				text.inputEl.addEventListener('keydown', (event) => {
					if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) this.submit();
				});
				const suggestions = this.plugin.suggestReadings(this.selection);
				if (suggestions.length) {
					const row = this.contentEl.createDiv({ cls: 'custom-furigana-quick-readings' });
					for (const reading of suggestions) {
						const button = row.createEl('button', { text: reading, attr: { type: 'button' } });
						button.addEventListener('click', () => {
							text.setValue(reading);
							this.reading = reading;
						});
					}
				}
				if (!Platform.isMobileApp) text.inputEl.focus();
			});

		new Setting(this.contentEl)
			.addButton((button) =>
				button.setButtonText(this.plugin.t('cancel')).onClick(() => this.close()),
			)
			.addButton((button) =>
				button
					.setButtonText(this.plugin.t('add'))
					.setCta()
					.onClick(() => this.submit()),
			);
	}

	private submit(): void {
		if (!this.reading) {
			new Notice(this.plugin.t('readingRequired'));
			return;
		}
		if (!this.plugin.isPluginActive() || !selectionIsCurrent(this.editor, this.selection, this.from, this.to)) {
			new Notice(this.plugin.t('selectionChanged'));
			this.close();
			return;
		}
		this.editor.replaceSelection(
			annotateWithFurigana(this.selection, this.selection, this.reading),
		);
		this.close();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

class DictionaryModal extends Modal {
	private selectedIndex = 0;
	private resultElements: HTMLElement[] = [];
	private candidates: DictionaryCandidate[];
	private readonly from: EditorPosition;
	private readonly to: EditorPosition;
	private opened = false;
	private list!: HTMLElement;
	private status!: HTMLElement;

	constructor(
		private readonly plugin: CustomFuriganaPlugin,
		private readonly editor: Editor,
		private readonly original: string,
		candidates: DictionaryCandidate[],
		private readonly loadDetails: () => Promise<DictionaryCandidate[]>,
	) {
		super(plugin.app);
		this.from = editor.getCursor('from');
		this.to = editor.getCursor('to');
		this.candidates = deduplicateDictionaryCandidates(candidates);
	}

	onOpen(): void {
		this.contentEl.empty();
		this.resultElements = [];
		this.modalEl.addClass('custom-furigana-dictionary-modal');
		this.setTitle(this.plugin.t('lookupTitle', { query: this.original }));
		this.contentEl.createEl('p', {
			cls: 'custom-furigana-modal-help',
			text: this.plugin.t('lookupHelp'),
		});

		this.opened = true;
		this.status = this.contentEl.createDiv({ text: this.plugin.t('loadingDetails') });
		this.list = this.contentEl.createDiv({ cls: 'custom-furigana-results' });
		this.renderCandidates();
		// Paint the quick results before reading any heavy dictionary shard.
		window.setTimeout(() => {
			if (!this.opened || !this.plugin.isPluginActive()) return;
			void this.loadDetails().then((details) => {
				if (!this.opened || !this.plugin.isPluginActive()) return;
				if (details.length) {
					this.candidates = deduplicateDictionaryCandidates([...this.candidates, ...details]).slice(0, this.plugin.settings.maxDictionaryResults);
					this.renderCandidates();
				}
				this.status.setText(this.candidates.length ? '' : this.plugin.t('notFound', { query: this.original }));
			}, (error) => {
				if (!this.opened || !this.plugin.isPluginActive()) return;
				console.warn('Custom Furigana dictionary details unavailable', error);
				this.status.setText(this.plugin.t('lookupFailed'));
			});
		}, 0);
		this.scope.register([], 'ArrowDown', (event) => {
			event.preventDefault();
			this.select(this.selectedIndex + 1);
			return false;
		});
		this.scope.register([], 'ArrowUp', (event) => {
			event.preventDefault();
			this.select(this.selectedIndex - 1);
			return false;
		});
		this.scope.register([], 'Enter', (event) => {
			if (event.isComposing || event.keyCode === 229) return;
			event.preventDefault();
			this.insert(this.selectedIndex);
			return false;
		});
	}

	private renderCandidates(): void {
		this.list.empty();
		this.resultElements = [];
		const list = this.list;

		this.candidates.forEach((candidate, index) => {
			const result = list.createEl('button', {
				cls: 'custom-furigana-result',
				attr: { type: 'button' },
			});
			const heading = result.createSpan({
				cls: 'custom-furigana-result-heading',
			});
			heading.createEl('strong', { text: candidate.word });
			heading.createSpan({
				cls: 'custom-furigana-result-reading',
				text: candidate.reading,
			});

			const badges = [
				...(candidate.isCommon ? [this.plugin.t('common')] : []),
				...(candidate.definitions.length && this.plugin.settings.uiLanguage === 'ko'
					? [
							candidate.definitionLanguage === 'ko'
								? this.plugin.t('koreanDefinition')
								: this.plugin.t('englishFallback'),
						]
					: []),
				...candidate.jlpt,
			];
			if (badges.length > 0) {
				heading.createSpan({
					cls: 'custom-furigana-result-badges',
					text: badges.join(' · '),
				});
			}

			result.createSpan({
				cls: 'custom-furigana-result-definition',
				text: candidate.definitions.join('; '),
			});
			if (candidate.partsOfSpeech.length > 0) {
				result.createSpan({
					cls: 'custom-furigana-result-pos',
					text: candidate.partsOfSpeech.join(', '),
				});
			}

			result.addEventListener('mouseenter', () => this.select(index));
			result.addEventListener('click', () => this.insert(index));
			this.resultElements.push(result);
		});

		this.select(this.selectedIndex);
	}

	private select(index: number): void {
		if (this.resultElements.length === 0) return;
		this.selectedIndex = Math.max(0, Math.min(index, this.resultElements.length - 1));
		this.resultElements.forEach((element, elementIndex) => {
			element.toggleClass('is-selected', elementIndex === this.selectedIndex);
		});
		this.resultElements[this.selectedIndex]?.scrollIntoView({ block: 'nearest' });
	}

	private insert(index: number): void {
		const candidate = this.candidates[index];
		if (!candidate) return;
		if (!this.plugin.isPluginActive() || !selectionIsCurrent(this.editor, this.original, this.from, this.to)) {
			new Notice(this.plugin.t('selectionChanged'));
			this.close();
			return;
		}
		this.editor.replaceSelection(
			annotateWithFurigana(this.original, candidate.word, candidate.reading),
		);
		this.close();
	}

	onClose(): void {
		this.opened = false;
		this.contentEl.empty();
	}
}

class CustomFuriganaSettingTab extends PluginSettingTab {
	constructor(private readonly plugin: CustomFuriganaPlugin) {
		super(plugin.app, plugin);
	}

	private colorDefinitions(theme: 'light' | 'dark'): SettingDefinition[] {
		const colors =
			theme === 'light'
				? this.plugin.settings.lightAutoColors
				: this.plugin.settings.darkAutoColors;
		const defaults =
			theme === 'light' ? DEFAULT_LIGHT_AUTO_COLORS : DEFAULT_DARK_AUTO_COLORS;
		const manual: SettingDefinition = {
			name: this.plugin.t('manualRubyColor'),
			desc: this.plugin.t('rubyColorDesc'),
			render: (setting) => {
				const value =
					theme === 'light'
						? this.plugin.settings.lightRubyColor
						: this.plugin.settings.darkRubyColor;
				setting
					.addColorPicker((picker) =>
						picker.setValue(value || currentAccentHex()).onChange(async (color) => {
							if (theme === 'light') this.plugin.settings.lightRubyColor = color;
							else this.plugin.settings.darkRubyColor = color;
							await this.plugin.saveAndApplySettings();
						}),
					)
					.addExtraButton((button) =>
						button
							.setIcon('reset')
							.setTooltip(this.plugin.t('resetColor'))
							.onClick(async () => {
								if (theme === 'light') this.plugin.settings.lightRubyColor = '';
								else this.plugin.settings.darkRubyColor = '';
								await this.plugin.saveAndApplySettings();
								this.update();
							}),
					);
			},
		};

		return [
			manual,
			...JLPT_LEVELS.map<SettingDefinition>((level) => ({
				name: this.plugin.t('autoRubyColor', {
					level: this.plugin.t(JLPT_LABEL_KEYS[level]),
				}),
				desc: this.plugin.t('autoRubyColorDesc'),
				render: (setting) => {
					setting
						.addColorPicker((picker) =>
							picker.setValue(colors[level]).onChange(async (color) => {
								colors[level] = color;
								await this.plugin.saveAndApplySettings();
							}),
						)
						.addExtraButton((button) =>
							button
								.setIcon('reset')
								.setTooltip(this.plugin.t('resetColor'))
								.onClick(async () => {
									colors[level] = defaults[level];
									await this.plugin.saveAndApplySettings();
									this.update();
								}),
						);
				},
			})),
		];
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const automaticLevelDefinitions = JLPT_LEVELS.map<SettingDefinition>(
			(level) => ({
				name: this.plugin.t('autoLevelToggle', {
					level: this.plugin.t(JLPT_LABEL_KEYS[level]),
				}),
				desc: this.plugin.t('autoLevelToggleDesc'),
				render: (setting) => {
					setting.addToggle((toggle) =>
						toggle
							.setValue(this.plugin.settings.autoLevelEnabled[level])
							.onChange(async (value) => {
								this.plugin.settings.autoLevelEnabled[level] = value;
								await this.plugin.saveAndApplySettings();
							}),
					);
				},
			}),
		);

		return [
			{
				type: 'group',
				heading: this.plugin.t('settingsTitle'),
				items: [
					{
						name: this.plugin.t('language'),
						desc: this.plugin.t('languageDesc'),
						render: (setting) => {
							setting.addDropdown((dropdown) =>
								dropdown
									.addOption('ko', this.plugin.t('languageKo'))
									.addOption('en', this.plugin.t('languageEn'))
									.addOption('ja', this.plugin.t('languageJa'))
									.setValue(this.plugin.settings.uiLanguage)
									.onChange(async (value) => {
										this.plugin.settings.uiLanguage = value as UiLanguage;
										await this.plugin.saveAndApplySettings();
										this.plugin.updateCommandNames();
										this.update();
									}),
							);
						},
					},
					{
						name: this.plugin.t('display'),
						desc: this.plugin.t('displayDesc'),
						render: (setting) => {
							setting.addDropdown((dropdown) =>
								dropdown
									.addOption('dictionary', this.plugin.t('modeDictionary'))
									.addOption('visible', this.plugin.t('modeVisible'))
									.addOption('hidden', this.plugin.t('modeHidden'))
									.setValue(this.plugin.settings.mode)
									.onChange(async (value) => {
										this.plugin.settings.mode = value as FuriganaMode;
										await this.plugin.saveAndApplySettings();
									}),
							);
						},
					},
					{
						name: this.plugin.t('rubySize'),
						desc: this.plugin.t('rubySizeDesc'),
						render: (setting) => {
							setting.addText((text) =>
								text
									.setPlaceholder('12px / 0.55em')
									.setValue(this.plugin.settings.rubySize)
									.onChange(async (value) => {
										const normalized = normalizeRubySize(value);
										text.inputEl.setCustomValidity(
											normalized ? '' : this.plugin.t('rubySizeInvalid'),
										);
										if (!normalized) return;
										this.plugin.settings.rubySize = normalized;
										await this.plugin.saveAndApplySettings();
									}),
							);
						},
					},
				],
			},
			{
				type: 'group',
				heading: this.plugin.t('automaticFurigana'),
				items: [
					...automaticLevelDefinitions,
					{
						name: this.plugin.t('livePreview'),
						desc: this.plugin.t('livePreviewDesc'),
						render: (setting) => {
							setting.addToggle((toggle) =>
								toggle
									.setValue(this.plugin.settings.livePreview)
									.onChange(async (value) => {
										this.plugin.settings.livePreview = value;
										await this.plugin.saveAndApplySettings();
									}),
							);
						},
					},
				],
			},
			{
				type: 'group',
				heading: this.plugin.t('lightModeColors'),
				items: this.colorDefinitions('light'),
			},
			{
				type: 'group',
				heading: this.plugin.t('darkModeColors'),
				items: this.colorDefinitions('dark'),
			},
			{
				type: 'group',
				heading: this.plugin.t('dictionary'),
				items: [
					{
						name: this.plugin.t('dictionaryStatus'),
						desc: this.plugin.dictionaryStatusText(),
					},
					{
						name: this.plugin.t('resultCount'),
						render: (setting) => {
							setting.addSlider((slider) =>
								slider
									.setLimits(5, 30, 1)
									.setValue(this.plugin.settings.maxDictionaryResults)
									.onChange(async (value) => {
										this.plugin.settings.maxDictionaryResults = value;
										await this.plugin.saveAndApplySettings();
									}),
							);
						},
					},
				],
			},
		];
	}
}

export default class CustomFuriganaPlugin extends Plugin {
	settings: FuriganaSettings = createDefaultSettings();
	settingsRevision = 0;
	autoFurigana!: AutoFuriganaEngine;
	private readonly dictionaryCache = new Map<string, DictionaryCandidate[]>();
	private settingsSaveTail: Promise<void> = Promise.resolve();
	private localDictionary!: LocalDictionary;
	private settingTab!: CustomFuriganaSettingTab;
	private ribbonButton: HTMLElement | null = null;
	private viewRefreshTimer: number | null = null;
	private viewRefreshForcePreview = false;
	private readingViewTimer: number | null = null;
	private mobileAuthoredTimer: number | null = null;
	private readingViewObserver: MutationObserver | null = null;
	private readingBlockObserver: IntersectionObserver | null = null;
	private readingBlockTimer: number | null = null;
	private readingBlockDrainInProgress = false;
	private readingEpoch = 0;
	private isUnloading = false;
	private readonly pendingReadingRoots = new Set<HTMLElement>();
	private readonly observedReadingRoots = new Set<HTMLElement>();
	private readonly readingRootSignatures = new WeakMap<HTMLElement, string>();
	private readonly authoredRootSignatures = new WeakMap<HTMLElement, string>();
	private readonly localizedCommands: Array<{
		command: Command;
		nameKey: TranslationKey;
	}> = [];

	captureRenderingEpoch(): number {
		return this.readingEpoch;
	}

	isRenderingEpochCurrent(epoch: number): boolean {
		return !this.isUnloading && epoch === this.readingEpoch;
	}

	t(
		key: TranslationKey,
		variables: Record<string, string | number> = {},
	): string {
		return translate(this.settings.uiLanguage, key, variables);
	}

	dictionaryStatusText(): string {
		return this.t(this.localDictionary?.status === 'ready' ? 'statusReadyOnDemand' : 'statusIdle');
	}

	updateCommandNames(): void {
		for (const { command, nameKey } of this.localizedCommands) {
			command.name = this.t(nameKey);
		}
	}

	async onload(): Promise<void> {
		this.isUnloading = false;
		await this.loadSettings();
		this.applySettings();
		this.autoFurigana = new AutoFuriganaEngine(this);
		this.startReadingBlockObserver();

		this.registerMarkdownPostProcessor((element) => {
			const renderedRoot = Platform.isMobileApp
				? canonicalReadingRoot(element)
				: element;
			if (Platform.isMobileApp) {
				this.queueMobileAuthoredViewportProcessing();
				const preview = renderedRoot.matches('.markdown-preview-view')
					? renderedRoot
					: renderedRoot.closest<HTMLElement>('.markdown-preview-view');
				if (
					!preview &&
					isBroadRenderedContainer(renderedRoot)
				) {
					return;
				}
				if (
					preview &&
					(!preview.closest('.workspace-leaf.mod-active') ||
						(preview.isConnected &&
							preview.getClientRects().length === 0) ||
						(renderedRoot.isConnected &&
							!isBroadRenderedContainer(renderedRoot) &&
							!isNearReadingViewport(renderedRoot)))
				) {
					return;
				}
			}
			const prepared = this.prepareRenderedFurigana(renderedRoot);
			if (prepared) {
				this.authoredRootSignatures.set(renderedRoot, generatedRubySourceSignature(renderedRoot, this.settingsRevision, 'authored'));
			} else {
				this.authoredRootSignatures.delete(renderedRoot);
			}
			if (this.settings.mode === 'dictionary') {
				this.observeReadingRoot(renderedRoot);
			}
		});
		this.registerEditorExtension(createLivePreviewExtension(this));
		this.settingTab = new CustomFuriganaSettingTab(this);
		this.addSettingTab(this.settingTab);
		this.ribbonButton = this.addRibbonIcon(
			'book-open',
			this.t('modeButtonTooltip'),
			(event) => this.openModeMenu(event),
		);
		this.updateModeButton();

		this.localizedCommands.push({
			nameKey: 'commandLookup',
			command: this.addCommand({
			id: 'lookup-and-add-furigana',
			name: this.t('commandLookup'),
			icon: 'languages',
			editorCallback: (editor) => void this.lookupAndInsert(editor),
			}),
		});

		this.localizedCommands.push({
			nameKey: 'commandManual',
			command: this.addCommand({
			id: 'add-furigana-manually',
			name: this.t('commandManual'),
			icon: 'braces',
			editorCheckCallback: (checking, editor) => {
				const selection = editor.getSelection();
				if (!selection) return false;
				if (!checking) new FuriganaInputModal(this, editor, selection).open();
				return true;
			},
			}),
		});

		this.localizedCommands.push({
			nameKey: 'commandRemove',
			command: this.addCommand({
			id: 'remove-furigana',
			name: this.t('commandRemove'),
			icon: 'eraser',
			editorCheckCallback: (checking, editor) => {
				const selection = editor.getSelection();
				if (!selection || stripFurigana(selection) === selection) return false;
				if (!checking) editor.replaceSelection(stripFurigana(selection));
				return true;
			},
			}),
		});

		for (const { nameKey, command } of createModeCommands(
			(key) => this.t(key),
			(mode) => this.setFuriganaMode(mode),
		)) {
			this.localizedCommands.push({ nameKey, command: this.addCommand(command) });
		}

		this.registerEvent(
			this.app.workspace.on('editor-menu', (menu, editor) => {
				menu.addItem((item) =>
					item
						.setTitle(this.t('menuLookup'))
						.setIcon('languages')
						.onClick(() => void this.lookupAndInsert(editor)),
				);
				if (editor.getSelection()) {
					menu.addItem((item) =>
						item
							.setTitle(this.t('menuManual'))
							.setIcon('braces')
							.onClick(() =>
								new FuriganaInputModal(this, editor, editor.getSelection()).open(),
							),
					);
				}
			}),
		);

		this.localDictionary = new LocalDictionary(this);
		this.localDictionary.initialize();
		this.registerDomEvent(
			document,
			'scroll',
			() => {
				if (Platform.isMobileApp) {
					this.queueMobileAuthoredViewportProcessing();
					if (this.settings.mode === 'dictionary') this.queueReadingViewProcessing();
				}
			},
			true,
		);
		this.registerEvent(
			this.app.workspace.on('active-leaf-change', () => {
				this.resetReadingWork();
				this.scheduleViewRefresh(false);
			}),
		);
		this.registerEvent(
			this.app.workspace.on('file-open', () => {
				this.resetReadingWork();
				this.scheduleViewRefresh(false);
			}),
		);
		this.registerEvent(this.app.workspace.on('layout-change', () => {
			if (Platform.isMobileApp) this.queueMobileAuthoredViewportProcessing();
			this.queueReadingViewProcessing();
		}));
		this.app.workspace.onLayoutReady(() => {
			if (this.isUnloading) return;
			try {
				this.startReadingViewObserver();
			} catch (error) {
				console.warn('Custom Furigana could not start the Reading View observer', error);
			}
			this.scheduleViewRefresh();
		});
	}

	onunload(): void {
		this.isUnloading = true;
		if (this.viewRefreshTimer !== null) {
			window.clearTimeout(this.viewRefreshTimer);
			this.viewRefreshTimer = null;
		}
		this.readingEpoch += 1;
		if (this.readingViewTimer !== null) {
			window.clearTimeout(this.readingViewTimer);
			this.readingViewTimer = null;
		}
		if (this.mobileAuthoredTimer !== null) {
			window.clearTimeout(this.mobileAuthoredTimer);
			this.mobileAuthoredTimer = null;
		}
		if (this.readingBlockTimer !== null) {
			window.clearTimeout(this.readingBlockTimer);
			this.readingBlockTimer = null;
		}
		this.readingViewObserver?.disconnect();
		this.readingViewObserver = null;
		this.readingBlockObserver?.disconnect();
		this.readingBlockObserver = null;
		this.observedReadingRoots.clear();
		this.pendingReadingRoots.clear();
		this.localDictionary?.destroy();
		this.autoFurigana?.clear();
		// Mobile Reading View DOM is ephemeral and Obsidian rerenders it after a
		// plugin lifecycle change. Rewriting the entire document during an already
		// stressed WebView unload can turn memory pressure into a reload loop.
		if (!Platform.isMobileApp) restoreGeneratedRuby(document);
		document.body.classList.remove(
			'custom-furigana-mode-hover',
			'custom-furigana-mode-always',
			'custom-furigana-mode-dictionary',
			'custom-furigana-mode-visible',
			'custom-furigana-mode-hidden',
		);
		document.documentElement.classList.remove('rt-always-visible');
		document.body.style.removeProperty('--custom-furigana-size');
		document.body.style.removeProperty('--custom-furigana-transition');
		document.body.style.removeProperty('--custom-furigana-light-color');
		document.body.style.removeProperty('--custom-furigana-dark-color');
		for (const level of JLPT_LEVELS) {
			document.body.style.removeProperty(
				`--custom-furigana-light-${level.toLowerCase()}-color`,
			);
			document.body.style.removeProperty(
				`--custom-furigana-dark-${level.toLowerCase()}-color`,
			);
		}
	}

	private async loadSettings(): Promise<void> {
		type LegacySettings = Omit<Partial<FuriganaSettings>, 'rubySize'> & {
			displayMode?: 'hover' | 'always';
			rubyColor?: string;
			rubyScope?: string;
			rubySize?: string | number;
		};
		const saved = (await readStoredSettings(() => this.loadData())) as LegacySettings;
		const {
			displayMode: _legacyDisplayMode,
			rubyColor: legacyRubyColor,
			rubyScope: _legacyRubyScope,
			...current
		} = saved;
		const defaults = createDefaultSettings();
		this.settings = {
			...defaults,
			...current,
			uiLanguage: saved.uiLanguage === 'en' || saved.uiLanguage === 'ja' || saved.uiLanguage === 'ko'
				? saved.uiLanguage
				: defaults.uiLanguage,
			mode: saved.mode === 'dictionary' || saved.mode === 'hidden' || saved.mode === 'visible'
				? saved.mode
				: defaults.mode,
			rubySize:
				normalizeRubySize(saved.rubySize ?? defaults.rubySize) ??
				defaults.rubySize,
			lightRubyColor: saved.lightRubyColor ?? legacyRubyColor ?? '',
			darkRubyColor: saved.darkRubyColor ?? legacyRubyColor ?? '',
			autoLevelEnabled: {
				...defaults.autoLevelEnabled,
				...(saved.autoLevelEnabled ?? {}),
			},
			lightAutoColors: {
				...defaults.lightAutoColors,
				...(saved.lightAutoColors ?? {}),
			},
			darkAutoColors: {
				...defaults.darkAutoColors,
				...(saved.darkAutoColors ?? {}),
			},
		};
	}

	async saveAndApplySettings(): Promise<void> {
		this.resetReadingWork();
		this.settingsRevision += 1;
		const snapshot = {
			...this.settings,
			autoLevelEnabled: { ...this.settings.autoLevelEnabled },
			lightAutoColors: { ...this.settings.lightAutoColors },
			darkAutoColors: { ...this.settings.darkAutoColors },
		};
		const save = this.settingsSaveTail.then(() => this.saveData(snapshot));
		this.settingsSaveTail = save.then(() => undefined, () => undefined);
		await save;
		if (this.isUnloading) return;
		this.dictionaryCache.clear();
		this.applySettings();
		this.updateModeButton();
		this.scheduleViewRefresh();
	}

	private applySettings(): void {
		document.documentElement.classList.remove('rt-always-visible');
		document.body.classList.remove(
			'custom-furigana-mode-hover',
			'custom-furigana-mode-always',
		);
		for (const mode of ['dictionary', 'visible', 'hidden'] as const) {
			document.body.classList.toggle(
				`custom-furigana-mode-${mode}`,
				this.settings.mode === mode,
			);
		}
		document.body.style.setProperty(
			'--custom-furigana-size',
			this.settings.rubySize,
		);
		document.body.style.setProperty(
			'--custom-furigana-light-color',
			this.settings.lightRubyColor || 'var(--interactive-accent)',
		);
		document.body.style.setProperty(
			'--custom-furigana-dark-color',
			this.settings.darkRubyColor || 'var(--interactive-accent)',
		);
		for (const level of JLPT_LEVELS) {
			document.body.style.setProperty(
				`--custom-furigana-light-${level.toLowerCase()}-color`,
				this.settings.lightAutoColors[level],
			);
			document.body.style.setProperty(
				`--custom-furigana-dark-${level.toLowerCase()}-color`,
				this.settings.darkAutoColors[level],
			);
		}
		document.body.style.setProperty(
			'--custom-furigana-transition',
			`${this.settings.transitionMs}ms`,
		);
	}

	private resetReadingWork(): void {
		this.readingEpoch += 1;
		this.autoFurigana?.cancelPending();
		if (this.readingViewTimer !== null) {
			window.clearTimeout(this.readingViewTimer);
			this.readingViewTimer = null;
		}
		if (this.mobileAuthoredTimer !== null) {
			window.clearTimeout(this.mobileAuthoredTimer);
			this.mobileAuthoredTimer = null;
		}
		if (this.readingBlockTimer !== null) {
			window.clearTimeout(this.readingBlockTimer);
			this.readingBlockTimer = null;
		}
		this.pendingReadingRoots.clear();
		this.readingBlockObserver?.disconnect();
		this.observedReadingRoots.clear();
	}

	/** The layout-ready callback can run synchronously during plugin onload,
	 * and file/leaf events may arrive during an editor transaction. */
	private scheduleViewRefresh(forcePreview = true): void {
		if (this.isUnloading) return;
		this.viewRefreshForcePreview ||= forcePreview;
		if (this.viewRefreshTimer !== null) return;
		this.viewRefreshTimer = window.setTimeout(() => {
			this.viewRefreshTimer = null;
			const forcePreview = this.viewRefreshForcePreview;
			this.viewRefreshForcePreview = false;
			if (this.isUnloading) return;
			try {
				this.refreshViews(forcePreview);
			} catch (error) {
				console.warn('Custom Furigana view refresh failed', error);
			}
		}, 0);
	}

	private refreshViews(forcePreview: boolean): void {
		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			const view = leaf.view as {
				containerEl?: HTMLElement;
				editor?: { cm?: EditorView };
				previewMode?: { rerender?: (force?: boolean) => void };
			};
			if (
				!view.containerEl?.closest('.workspace-leaf.mod-active') &&
				view.containerEl?.getClientRects().length === 0
			) {
				continue;
			}
			try {
				const editorView = view.editor?.cm;
				if (editorView && !editorView.composing) editorView.dispatch({});
				if (!Platform.isMobileApp && forcePreview) view.previewMode?.rerender?.(true);
			} catch (error) {
				// A stale or updating Markdown view must not abort plugin startup
				// or stop the remaining views from refreshing.
				console.warn('Custom Furigana could not refresh a Markdown view', error);
			}
		}
		if (Platform.isMobileApp) this.queueMobileAuthoredViewportProcessing();
		if (Platform.isMobileApp && this.settings.mode !== 'dictionary') {
			for (const preview of Array.from(
				document.querySelectorAll<HTMLElement>(
					'.workspace-leaf.mod-active .markdown-preview-view',
				),
			)) {
				unwrapAutomaticRuby(preview);
			}
			this.queueMobileAuthoredViewportProcessing();
			return;
		}
		this.queueReadingViewProcessing();
	}

	private startReadingBlockObserver(): void {
		this.readingBlockObserver?.disconnect();
		this.observedReadingRoots.clear();
		if (!('IntersectionObserver' in window)) {
			this.readingBlockObserver = null;
			return;
		}
		this.readingBlockObserver = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.target.instanceOf(HTMLElement)) {
						continue;
					}
					if (
						this.isUnloading ||
						this.settings.mode !== 'dictionary' ||
						!entry.target.isConnected
					) {
						this.readingBlockObserver?.unobserve(entry.target);
						this.observedReadingRoots.delete(entry.target);
						continue;
					}
					if (!entry.isIntersecting) continue;
					this.readingBlockObserver?.unobserve(entry.target);
					this.observedReadingRoots.delete(entry.target);
					this.queueReadingRoot(entry.target);
				}
			},
			{ rootMargin: Platform.isMobileApp ? '50% 0px 100% 0px' : '100% 0px 200% 0px' },
		);
	}

	private observeReadingRoot(root: HTMLElement): void {
		if (
			this.isUnloading ||
			this.settings.mode !== 'dictionary' ||
			!root.isConnected ||
			isEditableCodeMirrorContent(root)
		) {
			return;
		}
		this.pruneObservedReadingRoots();
		const preview = root.matches('.markdown-preview-view')
			? root
			: root.closest<HTMLElement>('.markdown-preview-view');
		const blockRoots =
			Platform.isMobileApp &&
			preview &&
			root.matches(
				'.markdown-preview-view, .markdown-preview-sizer, .markdown-preview-section',
			)
				? mobileViewportReadingRoots(preview)
				: renderedBlockRoots(root);
		const candidates = new Set(
			blockRoots.map(canonicalReadingRoot),
		);
		for (const renderedRoot of candidates) {
			if (!renderedRoot.isConnected || isEditableCodeMirrorContent(renderedRoot)) {
				continue;
			}
			if (
				Platform.isMobileApp &&
				(!renderedRoot.closest('.workspace-leaf.mod-active') ||
					!isNearReadingViewport(renderedRoot))
			) {
				continue;
			}
			if (this.readingBlockObserver) {
				if (this.observedReadingRoots.has(renderedRoot)) continue;
				while (
					Platform.isMobileApp &&
					this.observedReadingRoots.size >= MOBILE_MAX_OBSERVED_READING_ROOTS
				) {
					const oldest = this.observedReadingRoots.values().next();
					if (oldest.done) break;
					this.readingBlockObserver.unobserve(oldest.value);
					this.observedReadingRoots.delete(oldest.value);
				}
				this.observedReadingRoots.add(renderedRoot);
				this.readingBlockObserver.observe(renderedRoot);
			} else if (!Platform.isMobileApp || isNearReadingViewport(renderedRoot)) {
				this.queueReadingRoot(renderedRoot);
			}
		}
	}

	private pruneObservedReadingRoots(): void {
		for (const observed of this.observedReadingRoots) {
			if (observed.isConnected) continue;
			this.readingBlockObserver?.unobserve(observed);
			this.observedReadingRoots.delete(observed);
		}
	}

	private queueReadingRoot(root: HTMLElement): void {
		if (
			this.isUnloading ||
			this.settings.mode !== 'dictionary' ||
			!root.isConnected
		) {
			return;
		}
		const canonical = canonicalReadingRoot(root);
		if (
			Platform.isMobileApp &&
			!canonical.closest('.workspace-leaf.mod-active')
		) {
			return;
		}
		while (
			Platform.isMobileApp &&
			this.pendingReadingRoots.size >= MOBILE_MAX_PENDING_READING_ROOTS &&
			!this.pendingReadingRoots.has(canonical)
		) {
			const oldest = this.pendingReadingRoots.values().next();
			if (oldest.done) break;
			this.pendingReadingRoots.delete(oldest.value);
		}
		this.pendingReadingRoots.add(canonical);
		this.scheduleReadingDrain();
	}

	private scheduleReadingDrain(): void {
		if (this.readingBlockTimer !== null || this.readingBlockDrainInProgress) {
			return;
		}
		this.readingBlockTimer = window.setTimeout(() => {
			this.readingBlockTimer = null;
			void this.drainReadingRoots();
		}, Platform.isMobileApp ? 16 : 0);
	}

	private async drainReadingRoots(): Promise<void> {
		if (
			this.readingBlockDrainInProgress ||
			this.isUnloading ||
			this.settings.mode !== 'dictionary'
		) {
			return;
		}
		this.readingBlockDrainInProgress = true;
		const epoch = this.readingEpoch;
		const maximum = Platform.isMobileApp
			? MOBILE_READING_ROOTS_PER_DRAIN
			: DESKTOP_READING_ROOTS_PER_DRAIN;
		try {
			let handled = 0;
			while (this.pendingReadingRoots.size > 0 && handled < maximum) {
				const iterator = this.pendingReadingRoots.values().next();
				if (iterator.done) break;
				const root = iterator.value;
				this.pendingReadingRoots.delete(root);
				handled += 1;
				if (
					this.isUnloading ||
					epoch !== this.readingEpoch ||
					this.settings.mode !== 'dictionary' ||
					!root.isConnected ||
					(Platform.isMobileApp && !isNearReadingViewport(root))
				) {
					continue;
				}

				const revision = this.settingsRevision;
				const sourceSignature = generatedRubySourceSignature(root, revision);
				const renderSignature = generatedRubySourceSignature(root, revision, 'all');
				if (this.readingRootSignatures.get(root) === renderSignature) continue;
				const needsFullPreparation = this.authoredRootSignatures.get(root) !==
					generatedRubySourceSignature(root, revision, 'authored');
				const completed = await this.processRenderedFurigana(
					root,
					needsFullPreparation,
					epoch,
				);
				if (
					!this.isUnloading &&
					root.isConnected &&
					epoch === this.readingEpoch &&
					revision === this.settingsRevision
				) {
					if (completed && generatedRubySourceSignature(root, revision) === sourceSignature) {
						this.authoredRootSignatures.set(root, generatedRubySourceSignature(root, revision, 'authored'));
						this.readingRootSignatures.set(root, generatedRubySourceSignature(root, revision, 'all'));
					}
				}
			}
		} finally {
			this.readingBlockDrainInProgress = false;
			if (
				!this.isUnloading &&
				this.settings.mode === 'dictionary' &&
				this.pendingReadingRoots.size > 0
			) {
				this.scheduleReadingDrain();
			}
		}
	}

	private startReadingViewObserver(): void {
		this.readingViewObserver?.disconnect();
		// On mobile, document-wide mutation observation feeds our own ruby DOM
		// writes back into the queue and retains virtualized nodes. Markdown render
		// callbacks plus the bounded scroll rescan below are sufficient.
		if (Platform.isMobileApp) {
			this.readingViewObserver = null;
			return;
		}
		this.readingViewObserver = new MutationObserver((mutations) => {
			if (this.isUnloading) return;
			const changedRoots = new Set<HTMLElement>();
			for (const mutation of mutations) {
				const nodes = mutation.type === 'characterData' ? [mutation.target] : Array.from(mutation.addedNodes);
				for (const node of nodes) {
					const element = node.instanceOf(HTMLElement)
						? node
						: node.parentElement;
					if (!element) continue;
					if (
						element.closest(
							'ruby.custom-furigana-ruby, .custom-furigana-editor-auto',
						)
					) {
						continue;
					}

					if (
						element.matches('.markdown-preview-view') ||
						element.closest('.markdown-preview-view')
					) {
						changedRoots.add(canonicalReadingRoot(element));
					}
					for (const preview of Array.from(
						element.querySelectorAll<HTMLElement>('.markdown-preview-view'),
					)) {
						changedRoots.add(preview);
					}
				}
			}
			for (const root of changedRoots) {
				if (!root.isConnected || isEditableCodeMirrorContent(root)) continue;
				if (this.settings.mode === 'dictionary') {
					this.observeReadingRoot(root);
				} else {
					for (const block of renderedBlockRoots(root)) this.prepareAuthoredRootIfNeeded(canonicalReadingRoot(block));
				}
			}
		});
		this.readingViewObserver.observe(document.body, {
			childList: true,
			characterData: true,
			subtree: true,
		});
	}

	private queueReadingViewProcessing(): void {
		if (this.isUnloading || this.settings.mode !== 'dictionary') {
			return;
		}
		if (this.readingViewTimer !== null) {
			window.clearTimeout(this.readingViewTimer);
		}
		this.readingViewTimer = window.setTimeout(() => {
			this.readingViewTimer = null;
			this.processReadingViews();
		}, Platform.isMobileApp ? 300 : 120);
	}

	private queueMobileAuthoredViewportProcessing(delay = 80): void {
		if (this.isUnloading || !Platform.isMobileApp || this.mobileAuthoredTimer !== null) return;
		this.mobileAuthoredTimer = window.setTimeout(() => {
			this.mobileAuthoredTimer = null;
			this.processMobileAuthoredViewport();
		}, delay);
	}

	private processMobileAuthoredViewport(): void {
		if (this.isUnloading) return;
		const preview = Array.from(
			document.querySelectorAll<HTMLElement>('.markdown-preview-view'),
		).find((view) => view.closest('.workspace-leaf.mod-active') && view.getClientRects().length > 0);
		if (!preview) return;

		let processed = 0;
		let pending = false;
		for (const root of mobileViewportReadingRoots(preview)) {
			const signature = generatedRubySourceSignature(root, this.settingsRevision, 'authored');
			if (this.authoredRootSignatures.get(root) === signature) continue;
			if (processed >= MOBILE_AUTHORED_ROOTS_PER_PASS) {
				pending = true;
				break;
			}
			const complete = this.prepareRenderedBlock(root);
			if (complete) {
				this.authoredRootSignatures.set(root, generatedRubySourceSignature(root, this.settingsRevision, 'authored'));
				if (this.settings.mode === 'dictionary') this.observeReadingRoot(root);
			} else if (generatedRubySourceSignature(root, this.settingsRevision, 'authored') !== signature) {
				pending = true;
			}
			processed += 1;
		}
		// The batch size is a time/memory budget, not a permanent render limit.
		if (pending) this.queueMobileAuthoredViewportProcessing(16);
	}

	private processReadingViews(): void {
		if (this.isUnloading || this.settings.mode !== 'dictionary') return;
		const views = Array.from(
			document.querySelectorAll<HTMLElement>('.markdown-preview-view'),
		);
		if (Platform.isMobileApp) {
			const active = views.find((view) =>
				view.closest('.workspace-leaf.mod-active'),
			);
			if (active) {
				for (const root of mobileViewportReadingRoots(active)) {
					this.observeReadingRoot(root);
				}
			}
			return;
		}
		for (const view of views) this.observeReadingRoot(view);
	}

	private prepareRenderedFurigana(root: HTMLElement): boolean {
		if (isEditableCodeMirrorContent(root)) return false;
		if (Platform.isMobileApp && isBroadRenderedContainer(root)) {
			const preview = root.matches('.markdown-preview-view')
				? root
				: root.closest<HTMLElement>('.markdown-preview-view');
			if (!preview?.closest('.workspace-leaf.mod-active')) return false;
			const blocks = mobileViewportReadingRoots(preview);
			let complete = true;
			for (const block of blocks.slice(0, MOBILE_AUTHORED_ROOTS_PER_PASS)) {
				const signature = generatedRubySourceSignature(block, this.settingsRevision, 'authored');
				if (this.authoredRootSignatures.get(block) === signature) continue;
				const blockComplete = this.prepareRenderedBlock(block);
				if (blockComplete) this.authoredRootSignatures.set(block, generatedRubySourceSignature(block, this.settingsRevision, 'authored'));
				complete = blockComplete && complete;
			}
			if (!complete || blocks.length > MOBILE_AUTHORED_ROOTS_PER_PASS) this.queueMobileAuthoredViewportProcessing();
			return complete && blocks.length <= MOBILE_AUTHORED_ROOTS_PER_PASS;
		}
		return this.prepareAuthoredRootIfNeeded(root);
	}

	private prepareAuthoredRootIfNeeded(root: HTMLElement): boolean {
		if (isEditableCodeMirrorContent(root)) return false;
		const signature = generatedRubySourceSignature(root, this.settingsRevision, 'authored');
		if (this.authoredRootSignatures.get(root) === signature) return true;
		const complete = this.prepareRenderedBlock(root);
		if (complete) this.authoredRootSignatures.set(root, generatedRubySourceSignature(root, this.settingsRevision, 'authored'));
		else this.authoredRootSignatures.delete(root);
		return complete;
	}

	private prepareRenderedBlock(
		root: HTMLElement,
		limit = Platform.isMobileApp ? MOBILE_AUTHORED_RUBY_LIMIT_PER_ROOT : Number.POSITIVE_INFINITY,
	): boolean {
		if (root.querySelector('ruby.custom-furigana-auto-ruby')) {
			this.readingRootSignatures.delete(canonicalReadingRoot(root));
		}
		unwrapAutomaticRuby(root);

		for (const ruby of Array.from(root.querySelectorAll('ruby'))) {
			ruby.classList.add(
				'custom-furigana-ruby',
				'custom-furigana-manual-ruby',
			);
		}

		const result = renderAuthoredRuby(root, limit);
		return !result.truncated;
	}

	private async processRenderedFurigana(
		root: HTMLElement,
		prepareWholeRoot = true,
		expectedEpoch = this.readingEpoch,
	): Promise<boolean> {
		// Never inject ruby markup into editable CodeMirror content. The editor
		// uses mark decorations instead, so its DOM reader cannot import <rt> text
		// into the Markdown source after a mobile WebView re-parenting operation.
		if (
			this.isUnloading ||
			expectedEpoch !== this.readingEpoch ||
			isEditableCodeMirrorContent(root)
		) {
			return false;
		}
		if (Platform.isMobileApp) {
			const preview = root.matches('.markdown-preview-view')
				? root
				: root.closest<HTMLElement>('.markdown-preview-view');
			if (preview && !preview.closest('.workspace-leaf.mod-active')) {
				return false;
			}
		}

		const renderRevision = this.settingsRevision;
		let completed = prepareWholeRoot
			? this.prepareRenderedFurigana(root)
			: true;

		if (!completed) {
			this.queueMobileAuthoredViewportProcessing();
			return false;
		}
		if (this.settings.mode !== 'dictionary') return false;
		let lastYield = performance.now();
		let automaticRubyCount = 0;
		for (const nodes of renderedTextRuns(root)) {
			if (
				this.isUnloading ||
				expectedEpoch !== this.readingEpoch ||
				renderRevision !== this.settingsRevision
			) {
				return false;
			}
			if (
				nodes.length === 0 ||
				nodes.some((node) => renderedBlockContainsRawRuby(node, root))
			) {
				continue;
			}
			const { parts, text } = renderedTextParts(nodes);
			if (!/\p{Script=Han}/u.test(text)) continue;
			if (Platform.isMobileApp && performance.now() - lastYield >= 12) {
				await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
				lastYield = performance.now();
			}
			try {
				const remaining = Platform.isMobileApp
					? MOBILE_AUTO_RUBY_LIMIT_PER_ROOT - automaticRubyCount
					: Number.POSITIVE_INFINITY;
				if (remaining <= 0) break;
				const enabledMatches = (await this.autoFurigana.annotateText(text))
					.filter((match) => this.settings.autoLevelEnabled[match.jlptLevel]);
				const matches = enabledMatches
					.slice(0, remaining)
					.map(autoMatchToRubyMatch);
				if (
					this.isUnloading ||
					expectedEpoch !== this.readingEpoch ||
					renderRevision !== this.settingsRevision
				) {
					return false;
				}
				if (matches.length === 0) continue;
				if (!renderedTextPartsAreCurrent(parts)) {
					completed = false;
					continue;
				}
				replaceRenderedMatches(parts, matches);
				automaticRubyCount += matches.length;
				if (
					Platform.isMobileApp &&
					automaticRubyCount >= MOBILE_AUTO_RUBY_LIMIT_PER_ROOT
				) {
					break;
				}
			} catch (error) {
				completed = false;
				console.warn('Custom Furigana automatic reading failed', error);
			}
		}

		if (!this.isUnloading && expectedEpoch === this.readingEpoch) {
			mergeAdjacentAutomaticRuby(root);
			return completed;
		}
		return false;
	}

	private openModeMenu(event: MouseEvent): void {
		const menu = new Menu();
		for (const { mode, labelKey, icon } of MODE_OPTIONS) {
			menu.addItem((item) =>
				item
					.setTitle(this.t(labelKey))
					.setIcon(icon)
					.setChecked(this.settings.mode === mode)
					.onClick(() => void this.setFuriganaMode(mode)),
			);
		}
		menu.showAtMouseEvent(event);
	}

	private async setFuriganaMode(mode: FuriganaMode): Promise<void> {
		if (this.settings.mode === mode) return;
		this.settings.mode = mode;
		await this.saveAndApplySettings();
		if (this.isUnloading || this.settings.mode !== mode) return;
		const noticeKey: Record<FuriganaMode, TranslationKey> = {
			dictionary: 'modeDictionaryNotice',
			visible: 'modeVisibleNotice',
			hidden: 'modeHiddenNotice',
		};
		new Notice(this.t(noticeKey[mode]));
	}


	private updateModeButton(): void {
		if (!this.ribbonButton) return;
		const labelKey: Record<FuriganaMode, TranslationKey> = {
			dictionary: 'modeDictionary',
			visible: 'modeVisible',
			hidden: 'modeHidden',
		};
		const label = `${this.t('modeButtonTooltip')}: ${this.t(
			labelKey[this.settings.mode],
		)}`;
		this.ribbonButton.setAttribute('aria-label', label);
		this.ribbonButton.setAttribute('data-tooltip-position', 'right');
	}

	private ensureJapaneseSelection(editor: Editor): string | null {
		const currentSelection = editor.getSelection().trim();
		if (currentSelection) return currentSelection;

		const cursor = editor.getCursor();
		const line = editor.getLine(cursor.line);
		JAPANESE_WORD.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = JAPANESE_WORD.exec(line)) !== null) {
			const start = match.index;
			const end = start + match[0].length;
			if (cursor.ch < start || cursor.ch > end) continue;
			const from: EditorPosition = { line: cursor.line, ch: start };
			const to: EditorPosition = { line: cursor.line, ch: end };
			editor.setSelection(from, to);
			return match[0];
		}
		return null;
	}

	isPluginActive(): boolean {
		return !this.isUnloading;
	}

	suggestReadings(word: string): string[] {
		return quickReadings(word, this.autoFurigana?.cachedWordReading(word));
	}

	private lookupAndInsert(editor: Editor): void {
		if (this.isUnloading) return;
		const query = this.ensureJapaneseSelection(editor);
		if (!query) {
			new Notice(this.t('selectJapanese'));
			return;
		}
		const quick: DictionaryCandidate[] = this.suggestReadings(query).slice(0, this.settings.maxDictionaryResults).map((reading) => ({
			word: query, reading, definitions: [], partsOfSpeech: [], definitionLanguage: 'en',
			isCommon: false, jlpt: [],
		}));
		new DictionaryModal(this, editor, query, quick, () => this.searchDictionary(query)).open();
	}

	private async searchDictionary(query: string): Promise<DictionaryCandidate[]> {
		const cacheKey = `${this.settings.uiLanguage}\u0000${query}`;
		const cached = this.dictionaryCache.get(cacheKey);
		if (cached) {
			this.dictionaryCache.delete(cacheKey);
			this.dictionaryCache.set(cacheKey, cached);
			return cached;
		}
		const result = await this.localDictionary.lookup(query);
		if (this.settings.uiLanguage === 'ko') {
			await this.localDictionary.ensureKoreanDictionary();
		}

		const candidates: DictionaryCandidate[] = [];
		for (const entry of result.entries) {
			const englishDefinitions = uniqueDictionaryStrings(
				entry.sense
					.flatMap((sense) => sense.gloss)
					.filter((gloss) => gloss.lang === 'eng')
					.map((gloss) => gloss.text),
			).slice(0, 6);
			const englishPartsOfSpeech = uniqueDictionaryStrings(
				entry.sense.flatMap((sense) => sense.partOfSpeech),
			).slice(0, 3);

			const exactWrittenForms = entry.kanji.filter(
				(form) => form.text === result.matchedQuery || form.text === query,
			);
			const writtenForms =
				exactWrittenForms.length > 0
					? exactWrittenForms
					: entry.kanji.length > 0
						? entry.kanji
						: entry.kana;
			for (const form of writtenForms) {
				const readings = entry.kanji.length
					? entry.kana.filter(
							(kana) =>
								kana.appliesToKanji.includes('*') ||
								kana.appliesToKanji.includes(form.text),
						)
					: entry.kana.filter((kana) => kana.text === form.text);

				for (const readingForm of readings) {
					const word = form.text;
					const reading = readingForm.text;
					const korean =
						this.settings.uiLanguage === 'ko'
							? this.localDictionary.lookupKorean(word)
							: null;
					candidates.push({
						word,
						reading,
						definitions: uniqueDictionaryStrings(
							korean?.definitions ?? englishDefinitions,
						).slice(0, 6),
						partsOfSpeech:
							uniqueDictionaryStrings(
								korean?.partsOfSpeech ?? englishPartsOfSpeech,
							).slice(0, 3),
						definitionLanguage: korean ? 'ko' : 'en',
						isCommon: form.common || readingForm.common,
						jlpt: [],
					});
				}
			}
		}

		candidates.sort((a, b) => {
			const exactA = a.word === result.matchedQuery ? 1 : 0;
			const exactB = b.word === result.matchedQuery ? 1 : 0;
			if (exactA !== exactB) return exactB - exactA;
			if (a.isCommon !== b.isCommon) return a.isCommon ? -1 : 1;
			return a.word.length - b.word.length;
		});

		const limited = deduplicateDictionaryCandidates(candidates).slice(
			0,
			this.settings.maxDictionaryResults,
		);
		if (!this.isUnloading) {
			this.dictionaryCache.set(cacheKey, limited);
			while (this.dictionaryCache.size > 64) this.dictionaryCache.delete(this.dictionaryCache.keys().next().value!);
		}
		return limited;
	}
}
