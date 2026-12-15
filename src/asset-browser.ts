import { App, Modal, TFile } from 'obsidian';
import { type AssetStatus, sourceForAssetScan } from './asset-tools';
import { type EagleReference, parseEagleReferences } from './eagle-library';

interface Row {
	note: TFile;
	id: string;
	status: AssetStatus;
}

const labels: Record<AssetStatus, string> = {
	missing: 'Missing', renamed: 'Renamed', unverified: 'Unverified', available: 'Available',
};
const pageSize = 50;

/** A snapshot, not a persistent index. Closing the dialog cancels pending work. */
export class AssetBrowser extends Modal {
	private rows: Row[] = [];
	private stopped = false;
	private timer?: number;
	private list: HTMLElement;
	private progress: HTMLElement;
	private summary: HTMLElement;
	private search: HTMLInputElement;
	private filter: HTMLSelectElement;
	private limit = pageSize;

	constructor(app: App, private inspect: (ref: EagleReference) => Promise<AssetStatus>,
		private selected?: { ids: string[]; note: string }) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText(this.selected ? 'Eagle image backlinks' : 'Eagle asset health');
		this.contentEl.createEl('p', { text: this.selected ? 'Other Markdown notes that reference the same Eagle item ID.' :
			'Checks file paths on registered and open libraries without switching libraries. Unmounted libraries and deep links without a file path are unverified.' });
		const controls = this.contentEl.createDiv({ cls: 'cmds-eagle-browser-controls' });
		this.filter = controls.createEl('select', { attr: { 'aria-label': this.selected ? 'Item ID' : 'File status' } });
		if (this.selected) {
			for (const id of this.selected.ids) this.filter.createEl('option', { text: id, value: id });
		} else {
			this.filter.createEl('option', { text: 'All statuses', value: '' });
			for (const [value, text] of Object.entries(labels)) this.filter.createEl('option', { text, value });
		}
		this.search = controls.createEl('input', { type: 'search', placeholder: 'Filter by note or item ID', attr: { 'aria-label': 'Filter results' } });
		this.progress = this.contentEl.createDiv({ cls: 'setting-item-description' });
		this.summary = this.contentEl.createEl('p');
		this.list = this.contentEl.createDiv({ cls: 'cmds-eagle-browser-results' });
		const refresh = () => {
			window.clearTimeout(this.timer);
			this.limit = pageSize;
			this.timer = window.setTimeout(() => this.render(), 100);
		};
		this.search.addEventListener('input', refresh);
		this.search.addEventListener('compositionend', refresh);
		this.filter.addEventListener('change', refresh);
		void this.scan().catch(() => this.progress.setText('Scan interrupted. Results are incomplete.'));
	}

	onClose(): void {
		this.stopped = true;
		window.clearTimeout(this.timer);
		this.contentEl.empty();
	}

	private async scan(): Promise<void> {
		const files = this.app.vault.getMarkdownFiles();
		const wanted = new Set(this.selected?.ids);
		const cache = new Map<string, Promise<AssetStatus>>();
		let next = 0, complete = 0, failed = 0;
		this.progress.setText(`Scanning ${files.length} notes…`);
		const worker = async () => {
			while (!this.stopped && next < files.length) {
				const note = files[next++];
				try {
					if (note.path === this.selected?.note) continue;
					const text = await this.app.vault.cachedRead(note);
					if (!text.includes('eagle://item/') && !text.includes('.library/images/')) continue;
					for (const ref of parseEagleReferences(sourceForAssetScan(text))) {
						if (this.stopped) return;
						if (this.selected && !wanted.has(ref.id)) continue;
						let status: AssetStatus = 'unverified';
						if (!this.selected && ref.filePath) {
							const check = cache.get(ref.filePath) ?? this.inspect(ref);
							cache.set(ref.filePath, check);
							status = await check;
						}
						this.rows.push({ note, id: ref.id, status });
					}
				} catch {
					failed++;
				} finally {
					complete++;
					if (!this.stopped && complete % 250 === 0) {
						this.progress.setText(`Scanned ${complete}/${files.length} notes…`);
						await new Promise(resolve => window.setTimeout(resolve, 0));
					}
				}
			}
		};
		await Promise.all(Array.from({ length: 6 }, worker));
		if (this.stopped) return;
		const rank = Object.keys(labels);
		this.rows.sort((a, b) => rank.indexOf(a.status) - rank.indexOf(b.status) || a.note.path.localeCompare(b.note.path));
		this.progress.setText(`${complete} notes checked · ${failed} read errors` + (this.selected ? '' : ' · ' +
			Object.entries(labels).map(([key, label]) => `${label}: ${this.rows.filter(row => row.status === key).length}`).join(' · ')));
		this.render();
	}

	private render(): void {
		if (this.stopped) return;
		const query = this.search.value.trim().normalize('NFC').toLowerCase();
		const filter = this.filter.value;
		const rows = this.rows.filter(row => (!filter || filter === (this.selected ? row.id : row.status)) &&
			`${row.note.path} ${row.id}`.normalize('NFC').toLowerCase().includes(query));
		this.list.empty();
		this.summary.setText(`${rows.length} matching note–item pairs`);
		for (const row of rows.slice(0, this.limit)) {
			const button = this.list.createEl('button', { cls: 'cmds-eagle-browser-row' });
			button.createSpan({ text: row.note.path });
			button.createEl('small', { text: this.selected ? row.id : `${labels[row.status]} · ${row.id}` });
			button.addEventListener('click', () => {
				this.close();
				void this.app.workspace.getLeaf('tab').openFile(row.note);
			});
		}
		if (rows.length > this.limit) this.list.createEl('button', { text: 'Show more' }).addEventListener('click', () => {
			this.limit += pageSize;
			this.render();
		});
	}
}
