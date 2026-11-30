/**
 * Links written inside property values.
 *
 * Bases only turns a value that is EXACTLY a wikilink or a bare URL into a
 * link (`LinkValue` / `UrlValue`); a Markdown link `[label](url)` stays a
 * plain string, which core renders as raw text. These helpers recognize all
 * three so pills, group headers and text cells can show the label and open
 * the target.
 */
import { App, Keymap } from 'obsidian';

/** A link found in a value: what to show and where it goes. */
export interface ParsedLink {
	/** The alias / label, else the note name (wikilinks) or the URL itself. */
	label: string;
	/** A vault link path (with any `#subpath`), or a URL when `external`. */
	target: string;
	/** True for URLs (browser / web viewer), false for notes in the vault. */
	external: boolean;
}

/** `[[path]]`, `[[path#heading]]`, `[[path|alias]]` — the heading is not followed. */
const WIKILINK = /^\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]$/;

/**
 * `[label](destination "title")`, CommonMark-ish: the label may hold one
 * level of balanced brackets (`[a [b] c](…)`), the destination is either
 * `<anything but angle brackets>` or a run without whitespace that may hold
 * one level of balanced parentheses (Wikipedia-style `…/Foo_(bar)`), and an
 * optional quoted or parenthesized title is ignored.
 */
const MD_LINK_SOURCE = String.raw`\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\(\s*(?:<([^<>\n]*)>|((?:[^\s()<>]|\([^\s()<>]*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)`;
const MD_LINK_WHOLE = new RegExp(`^${MD_LINK_SOURCE}$`);

/** A bare URL value: `scheme://…` or `mailto:…`, no whitespace. */
const BARE_URL = /^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:)\S+$/i;

/** A destination with a URL scheme (`https:`, `mailto:`, `obsidian:`…) leaves the vault. */
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Parse a value that is, in its entirety, one wikilink, Markdown link or URL. */
export function parseLink(text: string): ParsedLink | null {
	const s = text.trim();
	const wiki = WIKILINK.exec(s);
	if (wiki) {
		const target = wiki[1].trim();
		return { label: wiki[2] || target.split('/').pop() || target, target, external: false };
	}
	const md = MD_LINK_WHOLE.exec(s);
	if (md) return markdownLink(md);
	if (BARE_URL.test(s)) return { label: s, target: s, external: true };
	return null;
}

/**
 * Split text into plain runs and the Markdown links inside it, in order.
 * Images (`![alt](src)`) and escaped brackets (`\[…`) stay text. Returns a
 * single string when there is no link, so callers can test `length > 1`
 * or look for a non-string part.
 */
export function splitMarkdownLinks(text: string): (string | ParsedLink)[] {
	const parts: (string | ParsedLink)[] = [];
	const re = new RegExp(String.raw`(?<![!\\])${MD_LINK_SOURCE}`, 'g');
	let last = 0;
	for (let m = re.exec(text); m; m = re.exec(text)) {
		if (m.index > last) parts.push(text.slice(last, m.index));
		parts.push(markdownLink(m));
		last = m.index + m[0].length;
	}
	if (last < text.length) parts.push(text.slice(last));
	return parts;
}

/** True when the text holds at least one Markdown link. */
export function hasMarkdownLink(text: string): boolean {
	return splitMarkdownLinks(text).some((part) => typeof part !== 'string');
}

function markdownLink(m: RegExpExecArray): ParsedLink {
	const dest = (m[2] ?? m[3] ?? '').trim();
	const external = HAS_SCHEME.test(dest);
	// A Markdown link to a note percent-encodes its path (`My%20Note.md`);
	// the vault resolves the decoded form.
	const target = external ? dest : safeDecode(dest);
	return { label: m[1].trim() || dest, target, external };
}

function safeDecode(s: string): string {
	try {
		return decodeURI(s);
	} catch {
		return s;
	}
}

/**
 * Fill `el` with text whose Markdown links render as anchors, styled with
 * core's `internal-link` / `external-link` classes. A click on an anchor is
 * consumed (no navigation, no bubbling to a click-to-edit parent) and handed
 * to `open`.
 */
export function renderLinkedText(
	el: HTMLElement,
	text: string,
	open: (link: ParsedLink, evt: MouseEvent) => void,
): void {
	for (const part of splitMarkdownLinks(text)) {
		if (typeof part === 'string') {
			el.appendText(part);
			continue;
		}
		const a = el.createEl('a', {
			cls: part.external ? 'external-link' : 'internal-link',
			text: part.label,
			href: part.target,
			attr: part.external ? { target: '_blank', rel: 'noopener' } : { 'data-href': part.target },
		});
		a.addEventListener('click', (evt) => {
			evt.preventDefault();
			evt.stopPropagation();
			open(part, evt);
		});
	}
}

/**
 * Open a parsed link the way core does: notes through the workspace
 * (Cmd/Ctrl-click → new tab), URLs through `window.open`, which Obsidian
 * hands to the system browser — or to its web viewer for a modified click,
 * exactly like core's own external links (`RenderContext.renderExternalLink`
 * in 1.15.1's app.js).
 */
export function openLink(app: App, link: ParsedLink, sourcePath: string, evt: MouseEvent): void {
	const mod = Keymap.isModEvent(evt);
	if (link.external) {
		evt.win.open(link.target, typeof mod === 'boolean' ? '' : mod);
		return;
	}
	void app.workspace.openLinkText(link.target, sourcePath, mod);
}
