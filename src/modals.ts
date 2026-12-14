import {
	App,
	FuzzySuggestModal,
	FuzzyMatch,
	Notice,
	MarkdownView,
	Modal,
	Platform,
	Setting,
} from 'obsidian';
import { fsp } from './fs-utils';
import { extensionOf, isBrowserRenderableImage } from './eagle-paths';
import { pathToResourceUrl } from './platform-paths';
import { thumbnailCandidatePaths } from './vault-assets';
import { 
	EagleItem,
	FlatEagleFolder,
	EagleLibraryProfile,
	CMDSPACEEagleSettings,
	SearchScope,
	SUPPORTED_IMAGE_EXTENSIONS,
	SUPPORTED_VIDEO_EXTENSIONS,
	SUPPORTED_DOCUMENT_EXTENSIONS,
} from './types';
import { EagleApiService, buildEagleItemUrl } from './api';

type FileTypeCategory = 'images' | 'videos' | 'documents' | 'all';

export interface EagleSearchModalDeps {
	api: EagleApiService;
	settings: CMDSPACEEagleSettings;
	/** Supplied by the plugin so search-insert and capture emit the same canonical form. */
	buildEmbed: (item: EagleItem) => Promise<string>;
}

// Older Electron versions only signal composition through key code 229.
function composing(event: { isComposing: boolean; keyCode: number }): boolean {
	return event.isComposing || event.keyCode === 229;
}

/** Keep the IME's Enter from selecting an item or closing the prompt. */
abstract class EagleSuggestModal<T> extends FuzzySuggestModal<T> {
	constructor(app: App) {
		super(app);
		this.inputEl.addEventListener('keydown', evt => {
			if (composing(evt)) evt.stopImmediatePropagation();
		}, true);
	}
}

export class EagleSearchModal extends EagleSuggestModal<EagleItem> {
	private api: EagleApiService;
	private settings: CMDSPACEEagleSettings;
	private buildEmbed: (item: EagleItem) => Promise<string>;
	private allItems: EagleItem[] = [];
	private isLoading = false;
	private activeScopes: Set<SearchScope>;
	private activeFileTypes: Set<string>;
	private filterContainer: HTMLElement | null = null;
	private libraryNameEl: HTMLElement | null = null;
	private fetchLimit: number;
	/** True when the library holds more items than the pre-load cap. */
	private capped = false;
	private knownIds = new Set<string>();
	private keywordTimer: number | null = null;
	/** Guards the synthetic 'input' event we fire to refresh the list. */
	private refreshing = false;
	private closed = false;
	/** The open library's `.library` folder, where previews are looked up on disk. */
	private libraryPath: string | null = null;
	/** Item id → preview src, or null when the item has none. Survives re-renders while typing. */
	private thumbnailSrcs = new Map<string, string | null>();
	private thumbnailItems = new WeakMap<Element, EagleItem>();
	private thumbnailObserver: IntersectionObserver | null = null;

	constructor(app: App, deps: EagleSearchModalDeps) {
		super(app);
		const { api, settings } = deps;
		this.api = api;
		this.settings = settings;
		this.buildEmbed = deps.buildEmbed;
		this.activeScopes = new Set(settings.searchScope);
		this.activeFileTypes = new Set(settings.searchFileTypes);
		this.fetchLimit = settings.searchFetchLimit || 5000;
		this.setPlaceholder('Search Eagle items...');
		this.setInstructions([
			{ command: '↑↓', purpose: 'navigate' },
			{ command: '↵', purpose: 'insert link' },
			{ command: 'esc', purpose: 'dismiss' },
		]);
	}

	async onOpen(): Promise<void> {
		void super.onOpen();
		this.buildFilterUI();
		this.closed = false;
		this.inputEl.addEventListener('input', () => this.scheduleKeywordSearch());
		this.inputEl.addEventListener('compositionend', () => this.scheduleKeywordSearch());
		await this.loadItems();
	}

	onClose(): void {
		this.closed = true;
		if (this.keywordTimer !== null) window.clearTimeout(this.keywordTimer);
		this.thumbnailObserver?.disconnect();
		super.onClose();
	}

	/**
	 * Ask Eagle to search, debounced.
	 *
	 * The pre-loaded set is capped, and fuzzy matching only ever sees what was
	 * pre-loaded — which is why search used to miss most of a large library.
	 * Eagle's own keyword search covers everything, so its hits are merged in as
	 * the user types and anything new refreshes the list.
	 */
	private scheduleKeywordSearch(): void {
		if (this.closed || this.refreshing || this.isLoading) return;
		if (this.keywordTimer !== null) window.clearTimeout(this.keywordTimer);

		const query = this.inputEl.value.trim();
		if (!query) return;

		this.keywordTimer = window.setTimeout(() => {
			void this.runKeywordSearch(query);
		}, 250);
	}

	private async runKeywordSearch(query: string): Promise<void> {
		try {
			const found = await this.api.listItems({ keyword: query, limit: this.fetchLimit });
			if (this.closed || this.inputEl.value.trim() !== query) return;
			const added = found.filter(item => !this.knownIds.has(item.id));
			if (added.length === 0) return;

			for (const item of added) this.knownIds.add(item.id);
			this.allItems = this.allItems.concat(added);
			this.refreshList();
		} catch (error) {
			console.error('[CMDS Eagle] Keyword search failed:', error);
		}
	}

	/** Re-runs the suggester without re-entering the keyword search. */
	private refreshList(): void {
		if (this.closed) return;
		this.refreshing = true;
		this.inputEl.dispatchEvent(new Event('input'));
		this.refreshing = false;
	}

	private buildFilterUI(): void {
		// SuggestModal's own modalEl carries the `prompt` class — it is not a
		// descendant. Looking for a child `.prompt` found nothing and returned
		// early, so the scope filters, type filters and item count never rendered.
		const promptEl = this.modalEl.classList.contains('prompt')
			? this.modalEl
			: this.modalEl.querySelector('.prompt');
		if (!promptEl) return;

		this.filterContainer = createDiv({ cls: 'cmdspace-eagle-filters' });
		promptEl.insertBefore(this.filterContainer, promptEl.firstChild);

		const headerRow = this.filterContainer.createDiv({ cls: 'cmdspace-eagle-filter-header' });
		this.libraryNameEl = headerRow.createSpan({ cls: 'cmdspace-eagle-library-name', text: 'Loading...' });

		const scopeRow = this.filterContainer.createDiv({ cls: 'cmdspace-eagle-filter-row' });
		scopeRow.createSpan({ text: 'Search in:', cls: 'cmdspace-eagle-filter-label' });
		
		const scopeButtons = scopeRow.createDiv({ cls: 'cmdspace-eagle-filter-buttons' });
		this.createScopeButton(scopeButtons, 'name', 'Name');
		this.createScopeButton(scopeButtons, 'tags', 'Tags');
		this.createScopeButton(scopeButtons, 'annotation', 'Notes');
		this.createScopeButton(scopeButtons, 'folders', 'Folders');

		const typeRow = this.filterContainer.createDiv({ cls: 'cmdspace-eagle-filter-row' });
		typeRow.createSpan({ text: 'File types:', cls: 'cmdspace-eagle-filter-label' });
		
		const typeButtons = typeRow.createDiv({ cls: 'cmdspace-eagle-filter-buttons' });
		this.createTypeButton(typeButtons, 'images', 'Images');
		this.createTypeButton(typeButtons, 'videos', 'Videos');
		this.createTypeButton(typeButtons, 'documents', 'Docs');
		this.createTypeButton(typeButtons, 'all', 'All');
	}

	private createScopeButton(container: HTMLElement, scope: SearchScope, label: string): void {
		const btn = container.createEl('button', { 
			text: label,
			cls: `cmdspace-eagle-filter-btn ${this.activeScopes.has(scope) ? 'is-active' : ''}`
		});
		btn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			if (this.activeScopes.has(scope)) {
				if (this.activeScopes.size > 1) {
					this.activeScopes.delete(scope);
					btn.removeClass('is-active');
				}
			} else {
				this.activeScopes.add(scope);
				btn.addClass('is-active');
			}
			this.inputEl.dispatchEvent(new Event('input'));
		});
	}

	private createTypeButton(container: HTMLElement, category: FileTypeCategory, label: string): void {
		const isActive = this.isTypeCategoryActive(category);
		const btn = container.createEl('button', { 
			text: label,
			cls: `cmdspace-eagle-filter-btn ${isActive ? 'is-active' : ''}`
		});
		btn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.toggleTypeCategory(category);
			this.updateTypeButtonStates(container.parentElement!);
			this.inputEl.dispatchEvent(new Event('input'));
		});
	}

	private isTypeCategoryActive(category: FileTypeCategory): boolean {
		const extensions = this.getExtensionsForCategory(category);
		return category === 'all'
			? extensions.every(ext => this.activeFileTypes.has(ext))
			: extensions.some(ext => this.activeFileTypes.has(ext));
	}

	private getExtensionsForCategory(category: FileTypeCategory): readonly string[] {
		switch (category) {
			case 'images': return SUPPORTED_IMAGE_EXTENSIONS;
			case 'videos': return SUPPORTED_VIDEO_EXTENSIONS;
			case 'documents': return SUPPORTED_DOCUMENT_EXTENSIONS;
			case 'all': return [...SUPPORTED_IMAGE_EXTENSIONS, ...SUPPORTED_VIDEO_EXTENSIONS, ...SUPPORTED_DOCUMENT_EXTENSIONS];
		}
	}

	private toggleTypeCategory(category: FileTypeCategory): void {
		const extensions = this.getExtensionsForCategory(category);
		const isCurrentlyActive = this.isTypeCategoryActive(category);

		if (category === 'all') {
			if (isCurrentlyActive) {
				this.activeFileTypes = new Set(SUPPORTED_IMAGE_EXTENSIONS);
			} else {
				this.activeFileTypes = new Set([
					...SUPPORTED_IMAGE_EXTENSIONS,
					...SUPPORTED_VIDEO_EXTENSIONS,
					...SUPPORTED_DOCUMENT_EXTENSIONS
				]);
			}
		} else {
			if (isCurrentlyActive) {
				extensions.forEach(ext => this.activeFileTypes.delete(ext));
				if (this.activeFileTypes.size === 0) {
					SUPPORTED_IMAGE_EXTENSIONS.forEach(ext => this.activeFileTypes.add(ext));
				}
			} else {
				extensions.forEach(ext => this.activeFileTypes.add(ext));
			}
		}
	}

	private updateTypeButtonStates(typeRow: HTMLElement): void {
		const buttons = typeRow.querySelectorAll('.cmdspace-eagle-filter-btn');
		const categories: FileTypeCategory[] = ['images', 'videos', 'documents', 'all'];
		buttons.forEach((btn, idx) => {
			if (this.isTypeCategoryActive(categories[idx])) {
				btn.addClass('is-active');
			} else {
				btn.removeClass('is-active');
			}
		});
	}

	private async loadItems(): Promise<void> {
		if (this.isLoading) return;
		
		this.isLoading = true;
		try {
			const connected = await this.api.isConnected();
			if (!connected) {
				new Notice('Eagle is not running. Please start Eagle and try again.');
				this.close();
				return;
			}

			const [libraryName, libraryPath] = await Promise.all([
				this.api.getLibraryName(),
				this.settings.searchShowThumbnails ? this.api.getLibraryPath() : Promise.resolve(null),
			]);
			this.libraryPath = libraryPath ? libraryPath.replace(/\\/g, '/').replace(/\/+$/, '') : null;
			if (this.libraryNameEl && libraryName) {
				this.libraryNameEl.setText(`📚 ${libraryName}`);
			}

			// Without an explicit limit Eagle returns only its default 200 items,
			// so search silently saw a fraction of the library.
			this.allItems = await this.api.listItems({ limit: this.fetchLimit });
			this.capped = this.allItems.length >= this.fetchLimit;
			this.knownIds = new Set(this.allItems.map(item => item.id));

			if (this.libraryNameEl) {
				const count = this.allItems.length;
				const libraryText = libraryName ? `📚 ${libraryName}` : '📚 Eagle';
				this.libraryNameEl.setText(this.capped
					? `${libraryText} (${count.toLocaleString()}+ items — type to search the rest)`
					: `${libraryText} (${count.toLocaleString()} items)`);
			}

			this.refreshList();
		} catch (error) {
			console.error('Failed to load Eagle items:', error);
			new Notice('Failed to load Eagle items. Check console for details.');
		} finally {
			this.isLoading = false;
			this.scheduleKeywordSearch();
		}
	}

	getItems(): EagleItem[] {
		return this.allItems.filter(item => 
			this.activeFileTypes.has(item.ext.toLowerCase())
		);
	}

	getItemText(item: EagleItem): string {
		const parts: string[] = [];
		
		if (this.activeScopes.has('name')) {
			parts.push(item.name);
		}
		if (this.activeScopes.has('tags') && item.tags.length > 0) {
			parts.push(item.tags.join(' '));
		}
		if (this.activeScopes.has('annotation') && item.annotation) {
			parts.push(item.annotation);
		}
		if (this.activeScopes.has('folders') && item.folders.length > 0) {
			parts.push(item.folders.join('/'));
		}
		
		return parts.join(' ') || item.name;
	}

	renderSuggestion(match: FuzzyMatch<EagleItem>, el: HTMLElement): void {
		const item = match.item;

		const container = el.createDiv({ cls: 'cmdspace-eagle-suggestion' });
		if (this.settings.searchShowThumbnails) {
			this.renderThumbnail(container, item);
		}
		const infoDiv = container.createDiv({ cls: 'cmdspace-eagle-suggestion-info' });
		infoDiv.createDiv({ cls: 'cmdspace-eagle-suggestion-name', text: item.name });

		const metaDiv = infoDiv.createDiv({ cls: 'cmdspace-eagle-suggestion-meta' });
		metaDiv.createSpan({ text: item.ext.toUpperCase() });
		metaDiv.createSpan({ text: ' • ' });
		metaDiv.createSpan({ text: this.formatFileSize(item.size) });
		if (item.width && item.height) {
			metaDiv.createSpan({ text: ' • ' });
			metaDiv.createSpan({ text: `${item.width}×${item.height}` });
		}
		
		if (item.tags.length > 0) {
			const tagsDiv = infoDiv.createDiv({ cls: 'cmdspace-eagle-suggestion-tags' });
			item.tags.slice(0, 5).forEach(tag => {
				tagsDiv.createSpan({ cls: 'cmdspace-eagle-tag', text: tag });
			});
			if (item.tags.length > 5) {
				tagsDiv.createSpan({ cls: 'cmdspace-eagle-tag-more', text: `+${item.tags.length - 5}` });
			}
		}
	}

	/**
	 * A preview beside each result. The list is rebuilt on every keystroke, so a
	 * preview found once is reused; the rest are looked up only when their row
	 * scrolls into view, which keeps a long result list on a network library cheap.
	 */
	private renderThumbnail(container: HTMLElement, item: EagleItem): void {
		const img = container.createEl('img', {
			cls: 'cmdspace-eagle-suggestion-thumb',
			attr: { alt: '', decoding: 'async' },
		});

		const known = this.thumbnailSrcs.get(item.id);
		if (known !== undefined) {
			this.showThumbnail(img, known);
			return;
		}
		this.thumbnailItems.set(img, item);
		this.getThumbnailObserver().observe(img);
	}

	private getThumbnailObserver(): IntersectionObserver {
		if (!this.thumbnailObserver) {
			this.thumbnailObserver = new IntersectionObserver((entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					this.thumbnailObserver?.unobserve(entry.target);
					const item = this.thumbnailItems.get(entry.target);
					if (item) void this.loadThumbnail(entry.target as HTMLImageElement, item);
				}
			}, { root: this.resultContainerEl, rootMargin: '200px 0px' });
		}
		return this.thumbnailObserver;
	}

	private async loadThumbnail(img: HTMLImageElement, item: EagleItem): Promise<void> {
		let src = this.thumbnailSrcs.get(item.id);
		if (src === undefined) {
			src = await this.findThumbnailSrc(item);
			this.thumbnailSrcs.set(item.id, src);
		}
		this.showThumbnail(img, src);
	}

	private showThumbnail(img: HTMLImageElement, src: string | null): void {
		if (!src) {
			img.addClass('is-empty');
			return;
		}
		img.addEventListener('error', () => img.addClass('is-empty'), { once: true });
		img.src = src;
	}

	/**
	 * Eagle's preview, or the original when Eagle made none (small images). The
	 * likely paths are checked on disk first so most rows cost no API call; Eagle
	 * is asked only when the name on disk differs from the item name.
	 */
	private async findThumbnailSrc(item: EagleItem): Promise<string | null> {
		const candidates: string[] = [];
		if (this.libraryPath) {
			const folder = `${this.libraryPath}/images/${item.id}.info`;
			candidates.push(`${folder}/${item.name}_thumbnail.png`);
			if (isBrowserRenderableImage(item.ext)) {
				candidates.push(`${folder}/${item.name}.${item.ext}`);
			}
		}
		for (const path of candidates) {
			if (await this.isFile(path)) return pathToResourceUrl(path, Platform.resourcePathPrefix);
		}

		const reported = await this.api.getThumbnailPath(item.id);
		if (!reported) return null;
		for (const path of thumbnailCandidatePaths(reported)) {
			if (isBrowserRenderableImage(extensionOf(path)) && await this.isFile(path)) {
				return pathToResourceUrl(path, Platform.resourcePathPrefix);
			}
		}
		return null;
	}

	private async isFile(path: string): Promise<boolean> {
		try {
			return (await fsp.stat(path)).isFile();
		} catch {
			return false;
		}
	}

	onChooseItem(item: EagleItem, evt: MouseEvent | KeyboardEvent): void {
		if ('isComposing' in evt && (composing(evt))) return;
		void this.insertItemLink(item);
	}

	private async insertItemLink(item: EagleItem): Promise<void> {
		const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!activeView) {
			new Notice('No active Markdown editor');
			return;
		}

		const editor = activeView.editor;
		
		if (this.settings.insertAsEmbed) {
			editor.replaceSelection(await this.buildEmbed(item));
			new Notice(`Embedded: ${item.name}`);
			return;
		}

		const linkUrl = buildEagleItemUrl(item.id);
		let linkText: string;
		if (this.settings.linkFormat === 'wikilink') {
			linkText = `[[${linkUrl}|${item.name}]]`;
		} else {
			linkText = `[${item.name}](${linkUrl})`;
		}

		if (this.settings.insertThumbnail) {
			const card = this.buildLinkCard(item);
			editor.replaceSelection(card);
		} else {
			editor.replaceSelection(linkText);
		}

		new Notice(`Inserted link to: ${item.name}`);
	}

	private buildLinkCard(item: EagleItem): string {
		const linkUrl = buildEagleItemUrl(item.id);
		const tags = item.tags.map(t => `#${this.normalizeTag(t)}`).join(' ');
		const dimensions = item.width && item.height ? `${item.width}×${item.height}` : 'N/A';
		
		return `> [!cmdspace-eagle] ${item.name}
> 
> | Property | Value |
> |----------|-------|
> | **Type** | ${item.ext.toUpperCase()} |
> | **Size** | ${this.formatFileSize(item.size)} |
> | **Dimensions** | ${dimensions} |
> | **Tags** | ${tags || 'None'} |
> ${item.annotation ? `> **Annotation**: ${item.annotation}\n` : ''}
> [Open in Eagle](${linkUrl})

`;
	}

	private normalizeTag(tag: string): string {
		let normalized = tag.replace(/\s+/g, '-');
		if (this.settings.tagNormalization === 'lowercase') {
			normalized = normalized.toLowerCase();
		}
		if (this.settings.tagPrefix) {
			normalized = `${this.settings.tagPrefix}/${normalized}`;
		}
		return normalized;
	}

	private formatFileSize(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}
}

const ROOT_LABEL = '(Library root)';

export interface FolderChoice {
	kind: 'folder' | 'create';
	/** Empty for the library root. */
	folderId: string;
	/** Display path, e.g. 'Projects/Jazz Blend'. Empty for root. */
	folderPath: string;
	/** For kind 'create': the parent to create under, and the typed name. */
	parentId?: string;
	newFolderName?: string;
}

export class EagleFolderModal extends EagleSuggestModal<FolderChoice> {
	private folders: FlatEagleFolder[];
	private onSelect: (choice: FolderChoice) => void;
	private allowCreate: boolean;
	private allowRoot: boolean;

	constructor(
		app: App,
		folders: FlatEagleFolder[],
		onChoose: (choice: FolderChoice) => void,
		options?: { allowCreate?: boolean; allowRoot?: boolean; title?: string }
	) {
		super(app);
		this.folders = folders;
		this.onSelect = onChoose;
		this.allowCreate = options?.allowCreate ?? true;
		this.allowRoot = options?.allowRoot ?? true;
		this.setPlaceholder(options?.title ?? 'Select Eagle folder…');
	}

	getItems(): FolderChoice[] {
		const choices: FolderChoice[] = this.folders.map(folder => ({
			kind: 'folder',
			folderId: folder.id,
			folderPath: folder.path,
		}));
		if (this.allowRoot) {
			choices.unshift({ kind: 'folder', folderId: '', folderPath: '' });
		}
		const query = this.inputEl.value.trim();
		if (!this.allowCreate || !query || this.folders.some(folder => folder.path === query)) {
			return choices;
		}
		const separatorIndex = query.lastIndexOf('/');
		const newFolderName = query.slice(separatorIndex + 1).trim();
		const parentPath = query.slice(0, separatorIndex);
		const parent = separatorIndex >= 0 ? this.folders.find(folder => folder.path === parentPath) : undefined;
		if (!newFolderName || (separatorIndex >= 0 && !parent)) {
			return choices;
		}
		choices.push({
			kind: 'create',
			folderId: '',
			folderPath: parent ? `${parent.path}/${newFolderName}` : newFolderName,
			parentId: parent?.id ?? '',
			newFolderName,
		});
		return choices;
	}

	getItemText(item: FolderChoice): string {
		if (item.kind === 'create') {
			return `Create folder "${this.inputEl.value.trim()}"`;
		}
		// The root has no path, and an empty string fuzzy-matches nothing — it would
		// vanish from the list the moment the user typed anything.
		return item.folderPath || ROOT_LABEL;
	}

	renderSuggestion(match: FuzzyMatch<FolderChoice>, el: HTMLElement): void {
		const item = match.item;
		const container = el.createDiv({ cls: 'cmdspace-eagle-suggestion' });
		const infoDiv = container.createDiv({ cls: 'cmdspace-eagle-suggestion-info' });
		infoDiv.createDiv({
			cls: 'cmdspace-eagle-suggestion-name',
			text: item.kind === 'create' ? this.getItemText(item) : item.folderPath || ROOT_LABEL,
		});
		const folder = item.kind === 'folder' ? this.folders.find(folder => folder.id === item.folderId) : undefined;
		if (folder) {
			infoDiv.createDiv({ cls: 'cmdspace-eagle-suggestion-meta', text: `${folder.imageCount} items` });
		}
	}

	onChooseItem(item: FolderChoice): void {
		this.onSelect(item);
	}

	/**
	 * Called after the modal closes, including dismissal with no selection, so a
	 * caller awaiting a choice can settle its promise instead of leaking it.
	 */
	onClosed?: () => void;

	onClose(): void {
		super.onClose();
		this.onClosed?.();
	}
}

export class EagleLibraryModal extends EagleSuggestModal<EagleLibraryProfile> {
	private libraries: EagleLibraryProfile[];
	private activePath: string;
	private onSelect: (library: EagleLibraryProfile) => void;

	constructor(app: App, libraries: EagleLibraryProfile[], activePath: string, onChoose: (library: EagleLibraryProfile) => void) {
		super(app);
		this.libraries = libraries;
		this.activePath = activePath;
		this.onSelect = onChoose;
		this.setPlaceholder('Switch Eagle library…');
	}

	getItems(): EagleLibraryProfile[] {
		return this.libraries;
	}

	getItemText(item: EagleLibraryProfile): string {
		return item.name;
	}

	renderSuggestion(match: FuzzyMatch<EagleLibraryProfile>, el: HTMLElement): void {
		const library = match.item;
		const container = el.createDiv({ cls: 'cmdspace-eagle-suggestion' });
		const infoDiv = container.createDiv({ cls: 'cmdspace-eagle-suggestion-info' });
		const nameDiv = infoDiv.createDiv({ cls: 'cmdspace-eagle-suggestion-name', text: library.name });
		if (library.path === this.activePath) {
			nameDiv.createSpan({ cls: 'cmdspace-eagle-suggestion-meta', text: ' · open now' });
		}
		infoDiv.createDiv({ cls: 'cmdspace-eagle-suggestion-meta', text: library.path });
	}

	onChooseItem(item: EagleLibraryProfile): void {
		this.onSelect(item);
	}

	/**
	 * Called after the modal closes, including dismissal with no selection, so a
	 * caller awaiting a choice can settle its promise instead of leaking it.
	 */
	onClosed?: () => void;

	onClose(): void {
		super.onClose();
		this.onClosed?.();
	}
}

export interface ImagePasteChoiceResponse {
	choice: 'eagle' | 'local' | 'cloud' | 'cancel';
	rememberChoice: boolean;
}

export class ImagePasteChoiceModal extends Modal {
	private response: Partial<ImagePasteChoiceResponse> = { rememberChoice: false };
	private resolvePromise?: (value: ImagePasteChoiceResponse) => void;
	private cloudProviderName: string;

	constructor(app: App, cloudProviderName: string = 'Cloud') {
		super(app);
		this.cloudProviderName = cloudProviderName;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('cmdspace-paste-choice-modal');

		contentEl.createEl('h2', { text: 'Where to save image?' });

		const buttonContainer = contentEl.createDiv({ cls: 'cmdspace-paste-buttons' });

		const eagleBtn = buttonContainer.createEl('button', { 
			text: 'Eagle (local)',
			cls: 'mod-cta'
		});
		eagleBtn.addEventListener('click', () => {
			this.response.choice = 'eagle';
			this.close();
		});

		const localBtn = buttonContainer.createEl('button', { text: 'Vault (local)' });
		localBtn.addEventListener('click', () => {
			this.response.choice = 'local';
			this.close();
		});

		const cloudBtn = buttonContainer.createEl('button', { 
			text: `${this.cloudProviderName} (Cloud)`,
			cls: 'mod-warning'
		});
		cloudBtn.addEventListener('click', () => {
			this.response.choice = 'cloud';
			this.close();
		});

		new Setting(contentEl)
			.setName('Remember this choice')
			.setDesc('You can change this later in plugin settings')
			.addToggle((toggle) => {
				toggle.setValue(false).onChange((value) => {
					this.response.rememberChoice = value;
				});
			});
	}

	onClose(): void {
		if (this.resolvePromise) {
			this.resolvePromise({
				choice: this.response.choice ?? 'cancel',
				rememberChoice: this.response.rememberChoice ?? false,
			});
		}
	}

	getResponse(): Promise<ImagePasteChoiceResponse> {
		return new Promise((resolve) => {
			this.resolvePromise = resolve;
		});
	}
}

/** Confirm the operation and its scope before changing notes. */
export interface ConfirmActionOptions {
	title: string;
	body: string;
	confirmLabel?: string;
}

export class ConfirmActionModal extends Modal {
	private confirmed = false;
	private resolvePromise?: (value: boolean) => void;
	private title: string;
	private body: string;
	private confirmLabel: string;

	constructor(app: App, options: ConfirmActionOptions) {
		super(app);
		this.title = options.title;
		this.body = options.body;
		this.confirmLabel = options.confirmLabel ?? 'Continue';
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();

		contentEl.createEl('h2', { text: this.title });
		contentEl.createEl('p', { text: this.body });

		new Setting(contentEl)
			.addButton(button => button
				.setButtonText('Cancel')
				.onClick(() => this.close()))
			.addButton(button => button
				.setButtonText(this.confirmLabel)
				.setCta()
				.onClick(() => {
					this.confirmed = true;
					this.close();
				}));
	}

	onClose(): void {
		this.contentEl.empty();
		if (this.resolvePromise) {
			this.resolvePromise(this.confirmed);
		}
	}

	getResponse(): Promise<boolean> {
		return new Promise((resolve) => {
			this.resolvePromise = resolve;
		});
	}
}

/** Preserve remote results on save conflicts without automatically copying private URLs. */
export class UploadRecoveryModal extends Modal {
	constructor(app: App, private links: string[]) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText('Uploaded links');
		this.contentEl.createEl('p', { text: 'The note changed or could not be saved. Review these links before closing. No second upload is needed.' });
		this.contentEl.createEl('pre', { text: this.links.join('\n') });
		new Setting(this.contentEl).addButton(button => button.setButtonText('Copy links').onClick(async () => {
			await navigator.clipboard.writeText(this.links.join('\n'));
			new Notice('Links copied');
		}));
	}
}
