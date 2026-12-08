# Changelog

## 4.1.2

- Swap the default light and dark N1/N2 furigana colors.

## 4.1.1

- Rebuild Live Preview ruby when Obsidian switches between source and Live Preview modes, including when the document and viewport remain unchanged.
- Render authored ruby in detached Markdown fragments and distinguish raw braces from rendered ruby when checking cached DOM signatures.
- Process every mounted mobile Reading View block near the viewport in bounded batches, continuing until authored ruby is complete in all furigana modes.
- Remove the permanent authored-ruby limit in visible editor ranges and keep authored ruby independent of dictionary work.

## 4.1.0

- Bundle a compact reading index of 18,002 common Japanese written forms so manual furigana can suggest readings without loading dictionary definitions.
- Open dictionary results immediately, then load detailed definitions asynchronously; retain instant readings if the detailed lookup fails.
- Reuse recent automatic readings for manual suggestions, and bound the result and mobile shard caches.
- Prepare mobile dictionary files sequentially in the background without decoding the whole dictionary; pause preparation during active lookup or when the app is hidden.
- Protect IME composition and prevent delayed dictionary selection from replacing changed editor text.

## 4.0.15

- Use Obsidian-compatible window APIs for dictionary timers and existing index access, including popout windows.
- Tighten IndexedDB result types and keep the on-demand startup and mode command behavior introduced in 4.0.14.

## 4.0.14

- Add separate Dictionary, Visible, and Hidden mode commands that can each have their own hotkey; keep the ribbon mode menu.
- Avoid downloading, inflating, or indexing the full local dictionary at startup on desktop and mobile. Reuse an existing desktop lookup index when available, otherwise read only the needed small shard.
- Load the desktop tokenizer only for a base-form lookup, serialize its large file reads, and release it after idle time.
- Skip hidden editor tabs during refreshes, serialize settings saves for rapid mode switches, and ignore lookup results after unload.
- Add regression tests for direct mode commands, zero-I/O dictionary activation, shard caching, existing indexes, and desktop inflected lookup.

## 4.0.13

- Defer startup and mobile workspace view refreshes outside editor transactions, and isolate refresh failures so they cannot abort plugin activation.
- Recover from temporarily unreadable settings or invalid saved ruby sizes without overwriting the saved settings file on startup.
- Share okurigana alignment between automatic and manual furigana, including `勢い`, `言い訳` and `思いつく`.
- Prefer a complete JLPT reading when a single-kanji shard reading is a shorter prefix (e.g. `煙 → けむり`), without overriding distinct readings like `魂 → たましい`.
- Add regression coverage for issue #2 against the released reading shards and for settings load recovery.

## 4.0.12

- Trigger a fresh Obsidian Community review after the source dependency installation error in 4.0.11.

## 4.0.11

- Stop observing the entire document on mobile, removing the ruby DOM feedback loop that could repeatedly reload Android and iOS WebViews.
- Run automatic Reading View work only in Dictionary mode and only for the active note near the viewport.
- Keep authored ruby working while scrolling in Visible and Hidden modes through a separate bounded, dictionary-free viewport pass.
- Bound mobile intersection targets, pending blocks, per-frame work, and ruby insertions so virtual scrolling cannot grow an unlimited queue.
- Cancel stale Reading View work after note, tab, mode, settings, or plugin lifecycle changes.
- Keep Live Preview dictionary analysis single-flight and skip hidden mobile editors.
- Make long Japanese-line analysis linear instead of repeatedly copying suffixes and scanning unbounded compounds.
- Avoid double-reading automatic dictionary shards on mobile and pause a timed-out shard for the rest of a five-minute cooldown.
- Avoid rewriting the whole mobile document during plugin unload.

## 4.0.10

- Prevent mobile startup stalls by avoiding forced rerenders of every Markdown tab.
- Process mobile Reading View ruby as observed blocks enter the viewport instead of rescanning the entire document on every scroll.
- Serialize mobile Reading View work and yield within a 12 ms main-thread budget.
- Load the optional Korean dictionary only when a Korean dictionary search is requested on mobile.
- Do not rescan an entire Reading View on mobile scroll in Visible or Hidden mode.
- Avoid mobile feedback loops by relying on Obsidian's Markdown render events instead of observing every document mutation.
- Keep already generated automatic ruby intact while processing newly visible mobile content.
- Preserve Obsidian and embedded-renderer text anchors when generated ruby is restored or replaced.
- Draw automatic Live Preview readings with non-destructive mark decorations, protect IME composition, and apply only the newest debounced lookup.
- Improve okurigana alignment for words such as `勢い`, while keeping automatic ruby restricted to reliably aligned kanji ranges.
- Process desktop Reading View updates as visible blocks instead of rescanning every open preview after any DOM mutation.
- Preserve internal-link and tag-link DOM so heading/subpath navigation keeps its exact destination.

## 4.0.9

- Processes Reading View content added or replaced by Obsidian's virtual scrolling without requiring another mode switch.
- Debounces scroll and DOM updates and skips unchanged previews using a stable source-text signature.

## 4.0.8

- Combines text across inline elements before automatic lookup, so compounds such as `初対面` resolve as `しょたいめん`.
- Preserves vocabulary boundaries across whitespace, line breaks, paragraphs, and nested block elements.
- Replaces pairwise DOM Range boundary checks with a linear traversal and adds permanent DOM regression tests.

## 4.0.7

- Invalidates stale automatic-ruby work and fully rerenders Reading View when the display mode changes.
- Recognizes authored ruby even when Obsidian splits `漢字{よみ}` across multiple inline DOM elements.
- Prevents automatic ruby in blocks that still contain raw braces and restores generated markup when the plugin unloads.

## 4.0.6

- Processes authored and automatic ruby in a single Reading View pass so authored readings always take priority.
- Coalesces split automatic readings back into verified vocabulary compounds before rendering, including `低下` (`ていか`).
- Uses the requested N5–N1 default palette with separate Light and Dark colors for N2 and N1.

## 4.0.5

- Merges late per-kanji Reading View ruby back into known compounds and prevents automatic ruby from replacing authored ruby such as `下{くだ}り坂`.
- Migrated settings to Obsidian's declarative settings API; Obsidian 1.13.0 or newer is now required.

## 4.0.4

- Prefers OpenJLPT's verified vocabulary readings before automatic-reading shards.
- Ensures registered compounds such as `低下` use their word reading (`ていか`) instead of separate kanji readings (`ひく` + `した`).
- Updated the default JLPT colors for Light and Dark themes.

## 4.0.3

- Uses exact OpenJLPT vocabulary levels before falling back to kanji levels, so common words such as `自分` are classified correctly.
- Replaced the incomplete kanji-level source with OpenJLPT's supplemented N5–N1 kanji data.
- Verifies cached automatic-reading shards and replaces stale files, preventing compounds such as `低下` from falling back to separate readings.

## 4.0.2

- Replaced the furigana size slider with a free-form CSS length field.
- Treats unitless size values as pixels while supporting `px`, `em`, `rem`, `%`, and other CSS length units.
- Preserves legacy numeric settings as their original `em` values during migration.

## 4.0.1

- Updated settings headings to the official Obsidian API.
- Added build provenance attestations for release assets.
- Made English the primary README while retaining Korean and Japanese translations.
- Improved dictionary worker type safety and resolved scanner lint warnings.
- Limited automatic ruby to kanji spans while preserving okurigana, including contextual readings for `来た`, `来ます`, and related forms.

## 4.0.0

- Added non-destructive automatic furigana in Reading View and Live Preview.
- Added Dictionary, Visible, and Hidden display modes with a ribbon menu.
- Added JLPT-level filters and separate Light and Dark theme colors.
- Added local Japanese-Korean and Japanese-English dictionary lookup.
- Added Korean, English, and Japanese interfaces and documentation.
- Added low-memory, on-demand dictionary shards for mobile devices.
