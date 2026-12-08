// Preserve existing Text nodes when restoring ruby. Vue and other renderers use
// empty Text nodes as insertion anchors; Node.normalize() would remove them.
// renderedTextRuns/Parts already read adjacent Text nodes as one text run.
export function automaticRubyBase(node: ChildNode | null): string | null {
	if (!node?.instanceOf(HTMLElement)) return null;
	if (!node.matches('ruby.custom-furigana-auto-ruby')) return null;
	let base = '';
	for (const child of Array.from(node.childNodes)) {
		if (child.instanceOf(HTMLElement) && child.tagName === 'RT') continue;
		base += child.textContent ?? '';
	}
	return base || null;
}

export function generatedRubySource(ruby: HTMLElement): string {
	const base = automaticRubyBase(ruby) ?? Array.from(ruby.childNodes)
		.filter(
			(child) =>
				!(child.instanceOf(HTMLElement) && child.tagName === 'RT'),
		)
		.map((child) => child.textContent ?? '')
		.join('');
	const reading = ruby.querySelector(':scope > rt')?.textContent ?? '';
	const syntax = ruby.dataset.syntax;
	if (syntax === 'auto') return base;
	if (syntax === 'advanced') return `{${base}|${reading}}`;
	return `${base}{${reading}}`;
}

/**
 * Hash the renderer-owned source represented by a DOM subtree.
 *
 * Generated ruby is hashed as its original Markdown source, so replacing
 * `漢字` with an automatic ruby (or `漢字{かんじ}` with an authored one)
 * does not make the scheduler think that Obsidian rendered new content.
 */
export function generatedRubySourceSignature(
	root: ParentNode,
	revision: number,
	renderedState: 'source' | 'all' | 'authored' = 'source',
): string {
	let hash = 0x811c9dc5;
	let length = 0;
	const append = (value: string): void => {
		for (let index = 0; index < value.length; index += 1) {
			hash ^= value.charCodeAt(index);
			hash = Math.imul(hash, 0x01000193);
			length += 1;
		}
	};
	const visit = (node: Node): void => {
		if (node.nodeType === Node.TEXT_NODE) {
			append(node.nodeValue ?? '');
			return;
		}
		if (node.nodeType === Node.ELEMENT_NODE) {
			const element = node as HTMLElement;
			if (element.matches('ruby.custom-furigana-ruby[data-syntax]')) {
				// Source identity alone cannot tell whether Obsidian restored raw braces
				// into a reused render node. Include a marker for rendered ruby when
				// checking the current DOM, keeping the original source hash stable.
				if (renderedState === 'all' || (renderedState === 'authored' && element.dataset.syntax !== 'auto')) {
					append(`\0ruby:${element.dataset.syntax}\0`);
				}
				append(generatedRubySource(element));
				return;
			}
			if (element.matches('br, hr')) append('\n');
		}
		for (const child of Array.from(node.childNodes)) visit(child);
	};
	visit(root);
	return `${revision}:${length}:${hash >>> 0}`;
}

export function unwrapAutomaticRuby(root: HTMLElement): void {
	for (const ruby of Array.from(
		root.querySelectorAll('ruby.custom-furigana-auto-ruby'),
	)) {
		const base = automaticRubyBase(ruby);
		if (!base || !ruby.parentNode) continue;
		ruby.parentNode.replaceChild(document.createTextNode(base), ruby);
	}
}

export function restoreGeneratedRuby(root: ParentNode): void {
	for (const ruby of Array.from(
		root.querySelectorAll<HTMLElement>(
			'ruby.custom-furigana-ruby[data-syntax]',
		),
	)) {
		if (!ruby.parentNode) continue;
		ruby.parentNode.replaceChild(
			document.createTextNode(generatedRubySource(ruby)),
			ruby,
		);
	}
}
