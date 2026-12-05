const CSS_LENGTH_PATTERN =
	/^(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem|%|pt|pc|in|cm|mm|q|ch|ex|cap|ic|lh|rlh|vw|vh|vi|vb|vmin|vmax)$/iu;
const UNITLESS_LENGTH_PATTERN = /^(?:\d+(?:\.\d+)?|\.\d+)$/u;

export function normalizeRubySize(value: unknown): string | null {
	if (typeof value === 'number') {
		return Number.isFinite(value) && value > 0 ? `${value}em` : null;
	}

	if (typeof value !== 'string') return null;
	const trimmed = value.trim().toLowerCase();
	if (UNITLESS_LENGTH_PATTERN.test(trimmed)) {
		return Number.parseFloat(trimmed) > 0 ? `${trimmed}px` : null;
	}
	if (!CSS_LENGTH_PATTERN.test(trimmed)) return null;
	return Number.parseFloat(trimmed) > 0 ? trimmed : null;
}

/** Keep startup usable if synced settings are temporarily unavailable. */
export async function readStoredSettings(
	loadData: () => Promise<unknown>,
): Promise<Record<string, unknown>> {
	try {
		const saved = await loadData();
		return saved !== null && typeof saved === 'object' && !Array.isArray(saved)
			? saved as Record<string, unknown>
			: {};
	} catch (error) {
		console.warn('Custom Furigana could not read saved settings; using defaults for this session', error);
		// Do not save over the unread file during initialization.
		return {};
	}
}
