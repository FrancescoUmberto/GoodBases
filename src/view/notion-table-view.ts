/**
 * The `notion-table` Bases view: renders query results as a Notion-style table
 * with hover OPEN buttons, colored pills, inline editing, and a select editor
 * for pill cells. Re-renders from scratch on every `onDataUpdated`.
 */
import {
	BasesEntry,
	BasesPropertyId,
	BasesSortConfig,
	BasesView,
	BooleanValue,
	DateValue,
	Menu,
	Notice,
	NullValue,
	NumberValue,
	Platform,
	QueryController,
	StringValue,
	TFile,
	setIcon,
} from 'obsidian';
import { LOG_PREFIX, NOTION_TABLE_VIEW } from '../constants';
import {
	CalcKind,
	Calculations,
	calcKind,
	calcLabel,
	calcOptions,
	formatPercent,
	isLocalCalc,
	localCalcBase,
	parseCalculations,
	sampleValue,
	serializeCalculations,
} from '../lib/calculations';
import {
	ColumnWidths,
	MIN_COLUMN_WIDTH,
	TITLE_COLUMN_KEY,
	parseColumnWidths,
	serializeColumnWidths,
} from '../lib/column-widths';
import { PinnedColors, applyPillColor, parseColorSpec } from '../lib/colors';
import { splitDateTime } from '../lib/dates';
import { PillDetection, computePillProps, parsePinnedColors } from '../lib/pills';
import { hasMarkdownLink, openLink, parseLink, renderLinkedText } from '../lib/links';
import { isDateWidget, propertyWidget } from '../lib/property-types';
import { openTagSearch } from '../lib/tag-search';
import { ValueItem, valueToItems, valueToStrings } from '../lib/values';
import { DateEditor } from './date-editor';
import { FloatingEditor } from './floating-editor';
import { NotePageModal, OpenDateOpts, OpenSelectOpts } from './note-modal';
import { SelectEditor } from './select-editor';

/**
 * Internal shape of the core toolbar's new-item menu (`QueryController.
 * newItemMenu` — not in the public API). Guarded at runtime before use.
 */
interface CoreNewItemMenu {
	open(name?: string, frontmatterProcessor?: (fm: Record<string, unknown>) => void): Promise<void>;
	close(): void;
}

/**
 * Internal sort setter on `BasesViewConfig` — the public API only reads the
 * sort (`getSort`), while core's own table headers write it through this.
 * It removes any existing entry for the property, then (for ASC/DESC) puts
 * the property FIRST, so the clicked column becomes the primary sort and
 * earlier sorts stay as secondaries; NONE just removes it. Guarded at
 * runtime before use.
 */
interface CoreSortableConfig {
	setSortProperty(
		prop: BasesPropertyId,
		direction: 'ASC' | 'DESC' | 'NONE' | 'TOGGLE',
	): void;
}

/**
 * Internal per-view summary accessors on `BasesViewConfig` (the `summaries:
 * { prop: key }` map of the view config, which the public API doesn't
 * expose). Core's own footer reads and writes through these; `null` clears.
 * Guarded at runtime before use.
 */
interface CoreSummaryConfig {
	getSummaryKey(prop: BasesPropertyId): string | null;
	setSummaryKey(prop: BasesPropertyId, key: string | null): void;
}

/** What the synthetic Name column sorts by — the same as core's title column. */
const TITLE_SORT_PROPERTY: BasesPropertyId = 'file.name';

export class NotionTableView extends BasesView {
	readonly type = NOTION_TABLE_VIEW;
	private rootEl: HTMLElement;
	/** The controller this view was created for (holds the core toolbar). */
	private readonly queryCtrl: QueryController;
	/** True while the toolbar's New button is rerouted to the page panel. */
	private newButtonPatched = false;
	/** Pill / list classification, recomputed each update. */
	private pills: PillDetection = { pillProps: new Set(), listProps: new Set() };
	/** User-pinned value → color overrides from the `pinnedColors` view option. */
	private pinnedColors: PinnedColors = new Map();
	/** Column key → user-dragged width; unlisted columns size themselves. */
	private columnWidths: ColumnWidths = new Map();
	/** Property → LOCAL footer calculation (core ones live in the view's `summaries`). */
	private calculations: Calculations = new Map();
	/** How the Name column's icons render (the `titleIcon` view option). */
	private titleIcon = { mode: 'page', custom: '' };
	/**
	 * The open floating editor (select or date), if any — at most one at a
	 * time; also drives outside-click detection.
	 */
	private editor: FloatingEditor | null = null;

	constructor(controller: QueryController, parentEl: HTMLElement) {
		super(controller);
		this.queryCtrl = controller;
		this.rootEl = parentEl.createDiv({ cls: 'ntn-root' });
		this.register(() => this.closeEditor());
		// rootEl.doc resolves to the view's own document, so this also works
		// when the view lives in a popout window (plain `document` would not).
		// One persistent capture-phase listener that no-ops unless an editor is
		// open — do not revert to a per-editor `document.addEventListener`.
		this.registerDomEvent(this.rootEl.doc, 'mousedown', (evt) => {
			if (!this.editor) return;
			const target = evt.target as Node;
			if (this.editor.contains(target)) return;
			// A click on the anchoring cell is left to that cell's own click
			// handler, which toggles the editor shut (see openEditor).
			// Closing here too would let the click re-open it instead.
			if (this.editor.anchorEl.contains(target)) return;
			this.closeEditor();
		}, { capture: true });
		this.patchToolbarNew();
	}

	onDataUpdated(): void {
		// The toolbar may not have existed at construction time; retry until
		// the patch lands (no-op once it has).
		this.patchToolbarNew();
		const root = this.rootEl;
		root.empty();

		// Default-on: only an explicit `false` turns wrapping off (mirrors verticalLines).
		root.toggleClass('ntn-wrap', this.config.get('wrapCells') !== false);
		root.toggleClass('ntn-vlines', this.config.get('verticalLines') !== false);

		// The Name column already shows the file; a `file.name` column (added so
		// the Bases toolbar search matches names) would duplicate it.
		const props = this.config.getOrder().filter((p) => p !== TITLE_SORT_PROPERTY);
		this.pills = computePillProps(props, this.data.data, this.config, this.app);
		this.pinnedColors = parsePinnedColors(this.config.get('pinnedColors'));
		this.columnWidths = parseColumnWidths(this.config.get('columnWidths'));
		this.calculations = parseCalculations(this.config.get('calculations'));
		this.titleIcon = {
			mode: String(this.config.get('titleIcon') ?? 'page'),
			custom: String(this.config.get('titleIconCustom') ?? '').trim(),
		};

		const table = root.createEl('table', { cls: 'ntn-table' });

		// ---- Header ----
		const thead = table.createEl('thead');
		const headRow = thead.createEl('tr');
		const sorts = this.config.getSort();
		const thTitle = headRow.createEl('th', { cls: 'ntn-th ntn-col-title' });
		const titleLabel = thTitle.createSpan({ cls: 'ntn-th-content' });
		// "Hidden" clears the whole Name column of iconography — the header's
		// Notion type glyph as well as the per-row page icons.
		if (this.titleIcon.mode !== 'none') {
			titleLabel.createSpan({ cls: 'ntn-th-icon', text: 'Aa' });
		}
		titleLabel.createSpan({ text: 'Name' });
		this.setupColumn(thTitle, TITLE_COLUMN_KEY, 0);
		this.setupSort(thTitle, titleLabel, TITLE_SORT_PROPERTY, sorts);
		props.forEach((prop, i) => {
			const th = headRow.createEl('th', { cls: 'ntn-th' });
			const label = th.createSpan({ cls: 'ntn-th-content' });
			label.createSpan({ text: this.config.getDisplayName(prop) });
			// The title column occupies index 0, so property i sits at i + 1.
			this.setupColumn(th, prop, i + 1);
			this.setupSort(th, label, prop, sorts);
		});

		// ---- Body (group-aware) ----
		const tbody = table.createEl('tbody');
		const colCount = props.length + 1;

		for (const group of this.data.groupedData) {
			if (group.hasKey() && group.key) {
				const gRow = tbody.createEl('tr', { cls: 'ntn-group-row' });
				const gCell = gRow.createEl('td', { attr: { colspan: String(colCount) } });
				// The key renders like a cell's pills: a tag searches, and a
				// link (grouping by a `[[note]]` property) opens its note, as
				// core's group headers do. Links resolve from a note of the
				// group, which is where the link was written.
				const pills = gCell.createSpan({ cls: 'ntn-group-pills' });
				const sourcePath = group.entries[0]?.file.path ?? '';
				for (const item of valueToItems(group.key)) {
					this.renderPill(pills, item, sourcePath);
				}
				gCell.createSpan({ cls: 'ntn-group-count', text: String(group.entries.length) });
			}
			for (const entry of group.entries) {
				this.renderRow(tbody, entry, props);
			}
		}

		// ---- Calculate row (Notion's per-column footer) ----
		this.renderCalcRow(table, props);

		// ---- "+ New" footer ----
		const newRow = root.createDiv({ cls: 'ntn-new-row' });
		newRow.createSpan({ cls: 'ntn-new-plus', text: '+' });
		newRow.createSpan({ text: 'New' });
		newRow.addEventListener('click', () => void this.createAndOpenPage());
	}

	/**
	 * The text the Name column shows for a note: its file name, or — with the
	 * `nameFromTitle` view option on — a non-empty `title` frontmatter
	 * property (plugins like TaskNotes keep a readable title there and a slug
	 * as the file name). Lists/objects are ignored rather than stringified.
	 * Sorting by Name still uses `file.name`.
	 */
	private displayName(file: TFile): string {
		if (this.config.get('nameFromTitle') === true) {
			const title: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.title;
			if (typeof title === 'number') return String(title);
			if (typeof title === 'string' && title.trim()) return title.trim();
		}
		return file.basename;
	}

	private renderRow(
		tbody: HTMLElement,
		entry: BasesEntry,
		props: BasesPropertyId[],
	): void {
		const tr = tbody.createEl('tr', { cls: 'ntn-row' });

		// Title cell: page icon + name + hover OPEN button
		const titleTd = tr.createEl('td', { cls: 'ntn-td ntn-col-title' });
		this.applyColumnWidth(titleTd, TITLE_COLUMN_KEY);
		const titleWrap = titleTd.createDiv({ cls: 'ntn-title-wrap' });
		this.renderTitleIcon(titleWrap);
		const link = titleWrap.createSpan({
			cls: 'ntn-title-text',
			text: this.displayName(entry.file),
		});
		link.addEventListener('click', (evt) => {
			void this.app.workspace.openLinkText(
				entry.file.path, '', evt.ctrlKey || evt.metaKey,
			);
		});
		const openBtn = titleWrap.createSpan({ cls: 'ntn-open-btn', text: 'OPEN' });
		openBtn.addEventListener('click', (evt) => {
			evt.stopPropagation();
			// The `openMode` view option picks between a new tab (default)
			// and the Notion-style page panel.
			if (this.config.get('openMode') === 'panel') {
				this.openPagePanel(entry.file);
			} else {
				void this.app.workspace.openLinkText(entry.file.path, '', true);
			}
		});

		for (const prop of props) {
			const td = tr.createEl('td', { cls: 'ntn-td' });
			this.applyColumnWidth(td, prop);
			this.renderCell(td, entry, prop);
		}
	}

	/**
	 * Pin a cell to its column's dragged width. A column's width is the max
	 * over all its cells, so the constraint has to land on every `th`/`td` of
	 * the column, not just the header. `min-width` is part of it because the
	 * stylesheet pins the title column at 280px, and `max-width` because the
	 * table stays in `table-layout: auto` (switching to `fixed` would undo the
	 * `width: max-content` narrow-container fix — see bug history #4).
	 */
	private applyColumnWidth(cell: HTMLElement, key: string): void {
		const width = this.columnWidths.get(key);
		if (width === undefined) return;
		const px = `${width}px`;
		cell.setCssStyles({ width: px, minWidth: px, maxWidth: px });
	}

	/**
	 * The icon at the head of each Name cell. Notion's page emoji is the
	 * default, but it is a fixed glyph that can sit badly against a theme —
	 * so the `titleIcon` view option also offers Obsidian's own file icon
	 * (which takes the theme's color), any emoji or Lucide icon the user
	 * names, or no icon at all.
	 */
	private renderTitleIcon(wrap: HTMLElement): void {
		const { mode, custom } = this.titleIcon;
		if (mode === 'none') return;
		const el = wrap.createSpan({ cls: 'ntn-page-icon' });
		if (mode === 'theme') {
			this.setLucideIcon(el, 'file-text');
			return;
		}
		if (mode === 'custom' && custom) {
			// A bare lowercase word is a Lucide icon name; anything else — an
			// emoji, a letter, a symbol — is rendered as the text it is.
			const named = /^[a-z][a-z0-9-]*$/.test(custom);
			if (named && this.setLucideIcon(el, custom)) return;
			el.setText(custom);
			return;
		}
		// Both 'page' and a 'custom' with nothing filled in yet.
		el.addClass('ntn-page-icon-emoji');
		el.setText('📄');
	}

	/**
	 * Draw a Lucide icon into the span. Returns false — leaving the span
	 * untouched — when the name isn't a real icon, since `setIcon` fails
	 * silently and would otherwise leave an empty gap before the title.
	 */
	private setLucideIcon(el: HTMLElement, name: string): boolean {
		el.addClass('ntn-page-icon-lucide');
		setIcon(el, name);
		if (el.firstElementChild) return true;
		el.removeClass('ntn-page-icon-lucide');
		return false;
	}

	/** Apply a header cell's stored width and give it a drag-to-resize handle. */
	private setupColumn(th: HTMLElement, key: string, colIndex: number): void {
		this.applyColumnWidth(th, key);
		const handle = th.createDiv({ cls: 'ntn-col-resize' });

		handle.addEventListener('pointerdown', (evt: PointerEvent) => {
			// Keep the press off the header itself (and out of any text selection).
			evt.preventDefault();
			evt.stopPropagation();
			const startX = evt.clientX;
			const startWidth = th.getBoundingClientRect().width;
			const cells = this.columnCells(th, colIndex);
			let width = startWidth;
			// A click that never moves must not pin the column at its current
			// width — and must not write to the config, whose re-render would
			// replace this handle before the double-click reset could fire.
			let moved = false;

			// Capturing on the handle routes the rest of the gesture here, so
			// there are no document-level listeners to unregister on unload.
			handle.setPointerCapture(evt.pointerId);
			handle.addClass('ntn-col-resize-active');
			this.rootEl.addClass('ntn-resizing');

			const onMove = (e: PointerEvent) => {
				if (e.clientX === startX) return;
				moved = true;
				// No upper bound: a column may outgrow the pane and push the
				// table into .ntn-root's horizontal scroll, like Notion.
				width = Math.max(MIN_COLUMN_WIDTH, startWidth + e.clientX - startX);
				const px = `${Math.round(width)}px`;
				// Resize live off the DOM; the config write (and the re-render
				// it triggers) waits until the drag ends.
				for (const cell of cells) {
					cell.setCssStyles({ width: px, minWidth: px, maxWidth: px });
				}
			};
			const onEnd = () => {
				handle.removeEventListener('pointermove', onMove);
				handle.removeEventListener('pointerup', onEnd);
				handle.removeEventListener('pointercancel', onEnd);
				handle.removeClass('ntn-col-resize-active');
				this.rootEl.removeClass('ntn-resizing');
				if (moved) this.saveColumnWidth(key, Math.round(width));
			};
			handle.addEventListener('pointermove', onMove);
			handle.addEventListener('pointerup', onEnd);
			handle.addEventListener('pointercancel', onEnd);
		});

		// Notion's reset gesture: double-click a handle to size to content.
		handle.addEventListener('dblclick', (evt) => {
			evt.preventDefault();
			evt.stopPropagation();
			this.saveColumnWidth(key, null);
			// Re-render to drop the inline widths this column's cells carry.
			this.onDataUpdated();
		});
	}

	/**
	 * Notion's header interaction: a sorted column shows its direction arrow
	 * after the name, and clicking a header opens a menu with Sort ascending /
	 * Sort descending (plus Remove sort while the column is sorted). The write
	 * goes through the internal `setSortProperty` — if it's ever missing the
	 * header stays inert (arrow still drawn) and the toolbar's Sort menu keeps
	 * working, so the view degrades rather than breaks.
	 */
	private setupSort(
		th: HTMLElement,
		label: HTMLElement,
		prop: BasesPropertyId,
		sorts: BasesSortConfig[],
	): void {
		const active = sorts.find((s) => s.property === prop);
		if (active) {
			const arrow = label.createSpan({ cls: 'ntn-th-sort' });
			setIcon(arrow, active.direction === 'ASC' ? 'arrow-up' : 'arrow-down');
		}
		if (!this.sortableConfig()) return;
		th.addClass('ntn-th-sortable');
		th.addEventListener('click', (evt) => {
			// The resize handle sits inside the header; its drag (pointer
			// capture routes the click to the handle) and double-click reset
			// must not also pop the menu.
			if ((evt.target as HTMLElement).closest('.ntn-col-resize')) return;
			this.openHeaderMenu(th, prop, active?.direction);
		});
	}

	/** The column header's sort menu, dropped under the header like Notion's. */
	private openHeaderMenu(
		th: HTMLElement,
		prop: BasesPropertyId,
		current: 'ASC' | 'DESC' | undefined,
	): void {
		const config = this.sortableConfig();
		if (!config) return;
		this.closeEditor();
		const menu = new Menu();
		menu.addItem((item) => item
			.setTitle('Sort ascending')
			.setIcon('arrow-up')
			.setChecked(current === 'ASC')
			.onClick(() => config.setSortProperty(prop, 'ASC')));
		menu.addItem((item) => item
			.setTitle('Sort descending')
			.setIcon('arrow-down')
			.setChecked(current === 'DESC')
			.onClick(() => config.setSortProperty(prop, 'DESC')));
		if (current) {
			menu.addSeparator();
			menu.addItem((item) => item
				.setTitle('Remove sort')
				.setIcon('x')
				.onClick(() => config.setSortProperty(prop, 'NONE')));
		}
		// Anchor to the header rather than the pointer; th.doc keeps the menu
		// in the right window when the view lives in a popout.
		const rect = th.getBoundingClientRect();
		menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, th.doc);
	}

	/**
	 * Notion's "Calculate" footer: one cell per column that shows the chosen
	 * calculation as label + value, or a hover-revealed "Calculate" placeholder;
	 * either opens the menu. Computed over the whole filtered result (not per
	 * group). Core-backed calculations are read from the view's `summaries`
	 * and evaluated by `getSummaryValue`; Count all and the percentages —
	 * which core has no function for — are derived here (see lib/calculations).
	 */
	private renderCalcRow(table: HTMLElement, props: BasesPropertyId[]): void {
		const tr = table.createEl('tfoot').createEl('tr', { cls: 'ntn-calc-row' });
		const entries = this.data.data;
		this.renderCalcCell(tr, TITLE_COLUMN_KEY, TITLE_SORT_PROPERTY, entries);
		for (const prop of props) this.renderCalcCell(tr, prop, prop, entries);
	}

	private renderCalcCell(
		tr: HTMLElement,
		widthKey: string,
		prop: BasesPropertyId,
		entries: BasesEntry[],
	): void {
		const td = tr.createEl('td', { cls: 'ntn-td ntn-calc' });
		this.applyColumnWidth(td, widthKey);
		const kind = calcKind(sampleValue(entries, prop));
		const key = this.calculationFor(prop);
		if (key) {
			td.createSpan({ cls: 'ntn-calc-label', text: calcLabel(key, kind) });
			td.createSpan({ cls: 'ntn-calc-value', text: this.calcValue(prop, key, entries) });
		} else {
			const placeholder = td.createSpan({ cls: 'ntn-calc-placeholder' });
			placeholder.createSpan({ text: 'Calculate' });
			setIcon(placeholder.createSpan({ cls: 'ntn-calc-chevron' }), 'chevron-down');
		}
		td.addEventListener('click', () => this.openCalcMenu(td, prop, kind, key));
	}

	/** The column's calculation key: a local one wins, else the core summary. */
	private calculationFor(prop: BasesPropertyId): string | null {
		return this.calculations.get(prop) ?? this.summaryConfig()?.getSummaryKey(prop) ?? null;
	}

	/** Evaluate a calculation to its display text; `—` when core has no value. */
	private calcValue(prop: BasesPropertyId, key: string, entries: BasesEntry[]): string {
		if (!isLocalCalc(key)) return this.summaryText(prop, key, entries);
		const base = localCalcBase(key);
		if (base === null) return String(entries.length); // Count all
		// A percentage is a core count over the row count.
		const n = Number(this.summaryText(prop, base, entries));
		return Number.isFinite(n) ? formatPercent(n, entries.length) : '—';
	}

	private summaryText(prop: BasesPropertyId, key: string, entries: BasesEntry[]): string {
		const value = this.data.getSummaryValue(this.queryCtrl, entries, prop, key);
		return value instanceof NullValue ? '—' : value.toString();
	}

	/** The footer cell's menu: None, then the calculations for the column's kind. */
	private openCalcMenu(
		td: HTMLElement,
		prop: BasesPropertyId,
		kind: CalcKind,
		current: string | null,
	): void {
		this.closeEditor();
		const summary = this.summaryConfig();
		const menu = new Menu();
		menu.addItem((item) => item
			.setTitle('None')
			.setChecked(current === null)
			.onClick(() => this.setCalculation(prop, null)));
		menu.addSeparator();
		for (const opt of calcOptions(kind)) {
			// Core-backed choices need the internal setter to persist.
			if (!opt.local && !summary) continue;
			menu.addItem((item) => item
				.setTitle(opt.label)
				.setChecked(current === opt.key)
				.onClick(() => this.setCalculation(prop, opt.key)));
		}
		// The base's own summary formulas (its `summaries:` section), if any.
		const custom = summary ? this.customSummaryKeys() : [];
		if (custom.length) {
			menu.addSeparator();
			for (const key of custom) {
				menu.addItem((item) => item
					.setTitle(key)
					.setIcon('square-function')
					.setChecked(current === key)
					.onClick(() => this.setCalculation(prop, key)));
			}
		}
		const rect = td.getBoundingClientRect();
		menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, td.doc);
	}

	/**
	 * Persist a column's calculation. Local keys go to our `calculations`
	 * config entry and core keys to the view's `summaries` — each column holds
	 * at most one, so setting either side clears the other. Both writes save
	 * the view config, which re-renders us.
	 */
	private setCalculation(prop: BasesPropertyId, key: string | null): void {
		const summary = this.summaryConfig();
		const local = key !== null && isLocalCalc(key);
		// Core side: `setSummaryKey(null)` is a no-op (no save) when unset.
		summary?.setSummaryKey(prop, local ? null : key);
		// Local side: only write when something actually changes.
		const had = this.calculations.get(prop);
		if (local) {
			if (had === key) return;
			this.calculations.set(prop, key);
		} else {
			if (had === undefined) return;
			this.calculations.delete(prop);
		}
		this.config.set('calculations', serializeCalculations(this.calculations));
	}

	/** Names of the custom summary formulas defined in this base, if reachable. */
	private customSummaryKeys(): string[] {
		const query = (this.queryCtrl as unknown as {
			query?: { summaryFormulas?: Record<string, unknown> };
		}).query;
		const formulas = query?.summaryFormulas;
		return formulas && typeof formulas === 'object' ? Object.keys(formulas) : [];
	}

	/** The view config's internal summary accessors, or null if this Obsidian lacks them. */
	private summaryConfig(): CoreSummaryConfig | null {
		const cfg = this.config as unknown as Partial<CoreSummaryConfig>;
		return typeof cfg.getSummaryKey === 'function' && typeof cfg.setSummaryKey === 'function'
			? (cfg as CoreSummaryConfig)
			: null;
	}

	/** The view config's internal sort setter, or null if this Obsidian lacks it. */
	private sortableConfig(): CoreSortableConfig | null {
		const cfg = this.config as unknown as Partial<CoreSortableConfig>;
		return typeof cfg.setSortProperty === 'function' ? (cfg as CoreSortableConfig) : null;
	}

	/**
	 * Every `td` of one column, plus its header — body rows AND the Calculate
	 * footer. Group rows hold a single `colspan` cell, so they're skipped.
	 * Missing a row is not cosmetic: its cell keeps the column's OLD inline
	 * `min-width`, which holds the whole column at the old width, so dragging
	 * a resized column narrower left the border behind the pointer (#13).
	 */
	private columnCells(th: HTMLElement, colIndex: number): HTMLElement[] {
		const cells: HTMLElement[] = [th];
		const table = th.closest('table');
		if (!table) return cells;
		const nth = `td:nth-child(${colIndex + 1})`;
		const tds = table.querySelectorAll<HTMLElement>(
			`tr.ntn-row > ${nth}, tr.ntn-calc-row > ${nth}`,
		);
		tds.forEach((td) => cells.push(td));
		return cells;
	}

	/** Persist (or clear, with `null`) one column's width in the view config. */
	private saveColumnWidth(key: string, width: number | null): void {
		if (width === null) {
			this.columnWidths.delete(key);
		} else {
			this.columnWidths.set(key, width);
		}
		this.config.set('columnWidths', serializeColumnWidths(this.columnWidths));
	}

	private renderCell(td: HTMLElement, entry: BasesEntry, prop: BasesPropertyId): void {
		const value = entry.getValue(prop);
		const editable = prop.startsWith('note.');
		const propName = prop.split('.').slice(1).join('.');

		// ---- Pills (lists, tags, user-selected select-like properties) ----
		if (this.pills.pillProps.has(prop)) {
			const wrap = td.createDiv({ cls: 'ntn-pills' });
			for (const item of valueToItems(value)) {
				this.renderPill(wrap, item, entry.file.path);
			}
			// Tags and links included: such a pill acts on its own click (see
			// renderPill), the cell's empty space opens the editor.
			if (editable) {
				td.addClass('ntn-editable');
				td.addEventListener('click', () =>
					this.openSelectEditor(td, entry, prop, propName),
				);
				// Keep an open menu pointed at this re-rendered cell so
				// click-to-toggle keeps working after a write re-renders the table.
				this.editor?.reanchorIfMatches(td, entry.file.path, prop);
			}
			return;
		}

		// ---- Checkboxes write straight back to frontmatter ----
		if (value instanceof BooleanValue) {
			const cb = td.createEl('input', { type: 'checkbox', cls: 'ntn-checkbox' });
			cb.checked = value.isTruthy();
			if (editable) {
				cb.addEventListener('change', () => {
					void this.writeProperty(entry.file, propName, cb.checked);
				});
			} else {
				cb.disabled = true;
			}
			return;
		}

		// ---- Plain values: native render, click-to-edit for note.* ----
		const cellEl = td.createDiv({ cls: 'ntn-cell' });
		// Bases hands an empty cell over as a `NullValue`, not `null` — its
		// text is "null", which must never reach the cell or an editor.
		const isEmpty = value === null || value instanceof NullValue;
		const text = isEmpty ? '' : value.toString();
		if (value instanceof StringValue && hasMarkdownLink(text)) {
			// Core leaves a Markdown link (`[label](url)`) as raw text; show
			// the label as a link instead. Editing still shows the raw text.
			renderLinkedText(cellEl, text, (link, evt) =>
				openLink(this.app, link, entry.file.path, evt));
		} else if (value !== null) {
			value.renderTo(cellEl, this.app.renderContext);
		}
		if (!editable) return;
		td.addClass('ntn-editable');

		// ---- Dates: the calendar editor ----
		// A cell holding a date value, or an empty cell of a property the
		// vault registers as a date (so the first date can be picked too).
		const isDate = value instanceof DateValue ||
			(isEmpty && isDateWidget(propertyWidget(this.app, propName)));
		if (isDate) {
			td.addEventListener('click', () => this.openDateAt({
				anchor: td,
				file: entry.file,
				propName,
				current: text,
			}));
			this.editor?.reanchorIfMatches(td, entry.file.path, prop);
			return;
		}

		const kind = value instanceof NumberValue ? 'number' : 'text';
		td.addEventListener('click', (evt) => {
			// Don't hijack clicks on links rendered inside the cell.
			if ((evt.target as HTMLElement).closest('a')) return;
			this.editCell(td, entry, propName, text, kind);
		});
	}

	/** Swap a cell's content for an input; commit on Enter/blur, cancel on Esc. */
	private editCell(
		td: HTMLElement,
		entry: BasesEntry,
		propName: string,
		current: string,
		kind: 'text' | 'number',
	): void {
		if (td.querySelector('.ntn-input')) return; // already editing
		// Size the editor to the cell as it currently renders, rather than a
		// fixed size — measure before emptying (which would collapse the cell).
		const rect = td.getBoundingClientRect();
		// A cell taller than a single line (wrapped long text) needs a textarea
		// so the text wraps and stays visible; a single-line <input> would just
		// scroll it horizontally. Numbers always use a single-line input.
		const multiline = kind === 'text' && rect.height > 40;
		// The input goes INSIDE the cell's own padding, and .ntn-input is
		// border-box — so it has to be sized to the cell's CONTENT box. Using
		// the full border-box size made the column (and row) jump wider by the
		// padding for as long as the editor was open.
		const style = td.win.getComputedStyle(td);
		const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
		const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
		td.empty();
		const input = multiline
			? td.createEl('textarea', { cls: 'ntn-input ntn-textarea' })
			: td.createEl('input', { type: 'text', cls: 'ntn-input' });
		input.setCssStyles({
			width: `${Math.max(0, rect.width - padX)}px`,
			height: `${Math.max(0, rect.height - padY)}px`,
		});
		input.value = current;
		input.focus();
		input.select();

		let committed = false;
		const commit = () => {
			if (committed) return;
			committed = true;
			const raw = input.value.trim();
			// Unchanged value: no write fires, so Bases won't re-render — discard
			// the input ourselves, otherwise the edit box lingers in the cell.
			if (raw === current) {
				this.onDataUpdated();
				return;
			}
			let out: unknown = raw;
			if (kind === 'number') {
				const n = Number(raw);
				out = raw === '' ? null : (Number.isNaN(n) ? raw : n);
			} else if (raw === '') {
				out = null;
			}
			// Close the editor now rather than waiting for the write to land:
			// processFrontMatter hits disk and Bases only re-renders once the
			// metadata cache catches up, which leaves the input sitting in the
			// cell for a visible beat. The optimistic text is replaced by the
			// properly rendered value on the re-render that follows (or by the
			// truth from disk, if the write fails).
			td.empty();
			td.createDiv({ cls: 'ntn-cell', text: raw });
			void this.writeProperty(entry.file, propName, out);
		};

		input.addEventListener('keydown', (ev: Event) => {
			const evt = ev as KeyboardEvent;
			if (evt.key === 'Enter' && !evt.shiftKey) {
				// Shift+Enter inserts a newline in the textarea; plain Enter commits.
				evt.preventDefault();
				commit();
			} else if (evt.key === 'Escape') {
				committed = true; // suppress blur commit
				this.onDataUpdated(); // re-render, discarding the edit
			}
		});
		input.addEventListener('blur', commit);
	}

	private async writeProperty(file: TFile, propName: string, value: unknown): Promise<void> {
		try {
			await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
				if (value === null) {
					delete fm[propName];
				} else {
					fm[propName] = value;
				}
			});
			// Bases reacts to the metadata change and calls onDataUpdated for us.
		} catch (e) {
			console.error(`${LOG_PREFIX} failed to write property`, propName, e);
			new Notice(`Couldn't update "${propName}".`);
			this.onDataUpdated();
		}
	}

	/**
	 * Reroute the core toolbar's New button to the page panel while this
	 * view is active. The button lives on the query controller, outside this
	 * view's DOM, so its menu's `open` is shadowed on the instance and
	 * restored on unload. `newItemMenu` is internal API — if it ever moves,
	 * the guard below simply leaves the core behavior untouched (and the
	 * footer "+ New" falls back to its own capture flow).
	 */
	private patchToolbarNew(): void {
		if (this.newButtonPatched) return;
		const menu = (this.queryCtrl as unknown as { newItemMenu?: CoreNewItemMenu })
			.newItemMenu;
		if (!menu || typeof menu.open !== 'function' || typeof menu.close !== 'function') {
			return;
		}

		const orig = menu.open.bind(menu);
		const patched = async (
			name?: string,
			fmProc?: (fm: Record<string, unknown>) => void,
		): Promise<void> => {
			// Phones already get a full-screen tab from the core flow.
			if (Platform.isPhone) return orig(name, fmProc);
			let created: TFile | undefined;
			const ref = this.app.vault.on('create', (file) => {
				if (file instanceof TFile) created = file;
			});
			// Keep the core popover invisible for the instant it exists.
			const body = this.rootEl.doc.body;
			body.addClass('ntn-hide-new-popover');
			try {
				// The core flow still creates the file (folder + filter
				// frontmatter) and opens its popover, hidden by the class above.
				await orig(name, fmProc);
			} finally {
				this.app.vault.offref(ref);
				menu.close(); // tear down the hidden popover
				body.removeClass('ntn-hide-new-popover');
			}
			if (created) this.openPagePanel(created);
		};

		menu.open = patched;
		this.newButtonPatched = true;
		this.register(() => {
			// The bound original behaves identically for any later caller.
			menu.open = orig;
			this.newButtonPatched = false;
		});
	}

	/**
	 * "+ New" flow: create the note through the core Bases flow — so it lands
	 * in the configured folder and gets the frontmatter implied by the view's
	 * filters — then edit it in the centered Notion-style page panel instead
	 * of the small popover Obsidian anchors to the toolbar's New button.
	 */
	private async createAndOpenPage(): Promise<void> {
		// On phones the core flow already opens the note in a full-screen
		// tab; with the toolbar patch in place, createFileForView routes
		// through the patched menu, which opens the panel for us.
		if (Platform.isPhone || this.newButtonPatched) {
			await this.createFileForView();
			return;
		}
		// createFileForView resolves with void, so capture the file it
		// creates through the vault's create event.
		let created: TFile | undefined;
		const ref = this.app.vault.on('create', (file) => {
			if (file instanceof TFile) created = file;
		});
		try {
			await this.createFileForView();
		} finally {
			this.app.vault.offref(ref);
		}
		if (!created) return;

		// Dismiss the toolbar-anchored popover the core flow opened; the core
		// new-item menu closes itself on any click outside the popover.
		const doc = this.rootEl.doc;
		if (doc.querySelector('.bases-new-item-popover')) doc.body.click();

		this.openPagePanel(created);
	}

	/** Open a note centered in the Notion-style page panel. */
	private openPagePanel(file: TFile): void {
		new NotePageModal(this.app, file, {
			applyColor: (pill, text) => this.applyPillColor(pill, text),
			write: (f, propName, value) => this.writeProperty(f, propName, value),
			isPillProp: (name) =>
				this.pills.pillProps.has(`note.${name}` as BasesPropertyId),
			isListProp: (name) =>
				this.pills.listProps.has(`note.${name}` as BasesPropertyId),
			isDateProp: (name) => isDateWidget(propertyWidget(this.app, name)),
			openSelect: (opts) => this.openSelectAt(opts),
			openDate: (opts) => this.openDateAt(opts),
			reanchorEditor: (anchor, filePath, propName) =>
				void this.editor?.reanchorIfMatches(
					anchor, filePath, `note.${propName}` as BasesPropertyId,
				),
			closeEditor: () => this.closeEditor(),
		}).open();
	}

	/**
	 * One pill for one value item. A link — `[[note]]`, `[label](url)` or a
	 * bare URL — shows its label and opens on click; a real tag searches the
	 * vault (makeTagPill). Either click stops at the pill, so it never also
	 * opens the cell's select editor — the cell's empty space does that.
	 */
	private renderPill(container: HTMLElement, item: ValueItem, sourcePath: string): void {
		const pill = container.createSpan({ cls: 'ntn-pill' });
		this.applyPillColor(pill, item.text);
		const link = item.isTag ? null : parseLink(item.text);
		if (link) {
			pill.setText(link.label);
			pill.addClass('ntn-link-pill');
			pill.setAttr('title', link.target);
			pill.addEventListener('click', (evt) => {
				evt.stopPropagation();
				openLink(this.app, link, sourcePath, evt);
			});
			return;
		}
		pill.setText(item.text.replace(/^#/, ''));
		if (item.isTag) this.makeTagPill(pill, item.text);
	}

	/**
	 * Make a pill behave like a tag link: clicking it searches the vault, the
	 * way tags do in core Bases and in rendered notes. The click never reaches
	 * the cell, so a tag in an editable pill column doesn't also open the
	 * select editor — click the cell's empty space for that.
	 */
	private makeTagPill(pill: HTMLElement, tag: string): void {
		pill.addClass('ntn-pill-tag');
		pill.addEventListener('click', (evt) => {
			evt.stopPropagation();
			openTagSearch(this.app, tag);
		});
	}

	/** Color a pill element using this view's pinned-color overrides. */
	private applyPillColor(pill: HTMLElement, text: string): void {
		applyPillColor(pill, text, this.pinnedColors);
	}

	/** Open the Notion-style select editor for a pill cell of the table. */
	private openSelectEditor(
		td: HTMLElement,
		entry: BasesEntry,
		prop: BasesPropertyId,
		propName: string,
	): void {
		this.openSelectAt({
			anchor: td,
			file: entry.file,
			propName,
			current: valueToStrings(entry.getValue(prop)),
			isList: this.pills.listProps.has(prop),
		});
	}

	/**
	 * Open the select editor anchored anywhere — a table cell or a property
	 * row of the page panel. Known values always come from the live query
	 * result; lifetime stays with the view (outside-click / Esc / unload).
	 */
	private openSelectAt(opts: OpenSelectOpts): void {
		this.openEditor(opts.anchor, () => new SelectEditor({
			win: this.rootEl.win,
			container: opts.container ?? this.rootEl.doc.body,
			anchor: opts.anchor,
			entries: this.data.data,
			file: opts.file,
			current: opts.current,
			prop: `note.${opts.propName}` as BasesPropertyId,
			isList: opts.isList,
			applyColor: (pill, text) => this.applyPillColor(pill, text),
			write: (value) =>
				void this.writeProperty(opts.file, opts.propName, value)
					.then(() => opts.onWrite?.()),
			setColor: (value, color) => this.setPinnedColor(value, color),
			onClose: () => { this.editor = null; },
		}));
	}

	/**
	 * Open the calendar editor anchored to a date cell or property row. The
	 * time selector shows for properties the vault types as `datetime`, and
	 * for any value that already carries a time (so it's never silently
	 * dropped when the property isn't typed).
	 */
	private openDateAt(opts: OpenDateOpts): void {
		const withTime = propertyWidget(this.app, opts.propName) === 'datetime' ||
			splitDateTime(opts.current).time !== '';
		this.openEditor(opts.anchor, () => new DateEditor({
			win: this.rootEl.win,
			container: opts.container ?? this.rootEl.doc.body,
			anchor: opts.anchor,
			file: opts.file,
			current: opts.current,
			withTime,
			prop: `note.${opts.propName}` as BasesPropertyId,
			write: (value) =>
				void this.writeProperty(opts.file, opts.propName, value)
					.then(() => opts.onWrite?.()),
			onClose: () => { this.editor = null; },
		}));
	}

	/**
	 * Replace the open floating editor with a new one — unless the click is on
	 * the element whose editor is already open, which toggles it shut instead
	 * (the outside-mousedown listener leaves anchor clicks alone for this).
	 */
	private openEditor(anchor: HTMLElement, create: () => FloatingEditor): void {
		if (this.editor?.anchorEl === anchor) {
			this.closeEditor();
			return;
		}
		this.closeEditor();
		this.editor = create();
	}

	/**
	 * Pin a value to a color — a Notion palette name or any custom hex. Updates
	 * the live map for instant feedback in the open editor, then persists into
	 * the `pinnedColors` view option (replacing any prior entry for the same
	 * value) so it survives reloads and is editable from the view settings too.
	 * The stored spec is the resolved color's canonical name (`green`, or a
	 * normalized `#rrggbb`).
	 */
	private setPinnedColor(value: string, spec: string): void {
		const color = parseColorSpec(spec);
		if (!color) return;
		const bare = value.replace(/^#/, '');
		const key = bare.toLowerCase();
		this.pinnedColors.set(key, color);

		const raw = this.config.get('pinnedColors');
		const list = Array.isArray(raw) ? raw.map((s) => String(s)) : [];
		const kept = list.filter((item) => {
			const m = item.match(/^(.+?)\s*[=:]\s*(.+)$/);
			return m ? m[1].trim().replace(/^#/, '').toLowerCase() !== key : true;
		});
		kept.push(`${bare}=${color.name}`);
		this.config.set('pinnedColors', kept);
	}

	private closeEditor(): void {
		this.editor?.close();
		this.editor = null;
	}
}
