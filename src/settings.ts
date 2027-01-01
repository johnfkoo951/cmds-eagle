import { App, PluginSettingTab, Setting, Notice, requireApiVersion, SettingDefinitionItem } from 'obsidian';
import { userInfo } from 'os';
import CMDSPACELinkEagle from './main';
import { EagleApiService } from './api';
import {
	CloudProviderType,
	ImagePasteBehavior,
	LibraryTargetMode,
	FolderTargetMode,
	LinkMode,
	SearchScope,
	SUPPORTED_IMAGE_EXTENSIONS,
	SUPPORTED_VIDEO_EXTENSIONS,
	SUPPORTED_DOCUMENT_EXTENSIONS,
	ComputerProfile,
	CrossPlatformConversionMode,
	PlatformType,
	LibraryScanResult,
	EagleLibraryProfile,
} from './types';
import { findCurrentComputer, isAbsolutePath, profileLibraryRoot } from './platform-paths';
import { normalizeLibraryPath } from './eagle-library';

// Shown under the mode dropdown so the trade-off is visible at the point of choice.
const LINK_MODE_DESCRIPTIONS: Record<LinkMode, string> = {
	'photo-info': 'Thumbnail linked to Eagle, plus one line of metadata. Renders on every device.',
	'photo-only': 'Thumbnail linked to Eagle, nothing else. Renders on every device.',
	'link-only': 'Shows only the item name as an eagle:// hyperlink. Opens that item in Eagle without copying a file into the vault.',
	'cmds-eagle': 'Embeds the original by absolute file:// path, plus one line of metadata. Renders on registered desktops that mount the library — never on mobile.',
	'cmds-eagle-photo-only': 'Embeds only the original image by absolute file:// path, with no metadata line. Renders on registered desktops that mount the library — never on mobile.',
	'cmds-eagle-photo-link': 'Embeds the original image as an eagle:// hyperlink. Clicking the image opens that item in Eagle.',
};

const SCAN_EAGLE_LABEL = 'Scan Eagle';

/** One line of the settings screen. */
interface SettingRow {
	/** Needed when two rows of a section read the same. */
	id?: string;
	name: string;
	desc?: string;
	/** More words that find the row in the settings search. */
	aliases?: string[];
	/** Text only, with nothing to set: left out of the settings search. */
	note?: boolean;
	build: (row: Setting) => unknown;
}

interface SettingSection {
	heading?: string;
	rows: SettingRow[];
}

/**
 * The screen is one list, `sections()`. Obsidian 1.13 and later draws it
 * through `getSettingDefinitions()` and finds each row in the settings search;
 * older versions draw the same list in `display()`.
 */
export class CMDSPACEEagleSettingTab extends PluginSettingTab {
	plugin: CMDSPACELinkEagle;

	constructor(app: App, plugin: CMDSPACELinkEagle) {
		super(app, plugin);
		this.plugin = plugin;
	}

	/** One line that says what a scan changed, so the Notice is worth reading. */
	private describeScan(result: LibraryScanResult): string {
		const parts = [`Known libraries: ${result.total}`];
		if (result.pruned.length > 0) parts.push(`removed ${result.pruned.length} missing`);
		else if (result.missing.length > 0) parts.push(`${result.missing.length} missing`);
		return parts.join(' · ');
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return this.sections().map(({ heading, rows }) => ({
			type: 'group' as const,
			heading,
			id: heading ?? 'about',
			items: rows.map(({ id, name, desc, aliases, note, build }) => ({
				id: id ?? name,
				name,
				desc,
				aliases,
				searchable: !note,
				// a returned value would be taken for a clean-up function
				render: (row: Setting) => { build(row); },
			})),
		}));
	}

	/** Obsidian before 1.13. */
	display(): void {
		this.drawRows();
	}

	private drawRows(): void {
		const { containerEl } = this;
		containerEl.empty();
		for (const { heading, rows } of this.sections()) {
			if (heading) new Setting(containerEl).setName(heading).setHeading();
			for (const { name, desc, build } of rows) {
				const row = new Setting(containerEl).setName(name);
				if (desc) row.setDesc(desc);
				build(row);
			}
		}
	}

	/** Draw again after a change that shows, hides or renames other rows. */
	private redraw(): void {
		if (requireApiVersion('1.13.0')) this.update();
		else this.drawRows();
	}

	private sections(): SettingSection[] {
		const s = this.plugin.settings;
		return [
			{
				heading: 'Connection',
				rows: [
					{
						name: 'Eagle API base URL',
						desc: 'The base URL for Eagle\'s local API (default: http://localhost:41595)',
						build: (row) => row
							.addText(text => text
								.setPlaceholder('http://localhost:41595')
								.setValue(this.plugin.settings.eagleApiBaseUrl)
								.onChange(async (value) => {
									this.plugin.settings.eagleApiBaseUrl = value || 'http://localhost:41595';
									await this.plugin.saveSettings();
								})),
					},
					{
						name: 'Connection timeout',
						desc: 'Timeout in milliseconds for API requests',
						build: (row) => row
							.addText(text => text
								.setPlaceholder('5000')
								.setValue(this.plugin.settings.connectionTimeout.toString())
								.onChange(async (value) => {
									const num = parseInt(value, 10);
									if (!isNaN(num) && num > 0) {
										this.plugin.settings.connectionTimeout = num;
										await this.plugin.saveSettings();
									}
								})),
					},
					{
						name: 'Test connection',
						desc: 'Check if Eagle is running and accessible',
						build: (row) => row
							.addButton(button => button
								.setButtonText('Test')
								.onClick(async () => {
									const api = new EagleApiService(this.plugin.settings);
									const info = await api.getApplicationInfo();
									if (info) {
										new Notice(`✓ Connected to Eagle ${info.version} (${info.platform})`);
									} else {
										new Notice('Failed to connect to Eagle. Make sure Eagle is running.');
									}
								})),
					},
				],
			},
			{
				heading: 'Eagle libraries',
				rows: [
					this.noteRow('libraries-about', (infoEl) => {
						infoEl.setText('Eagle opens one library at a time. Importing into another library switches the app to it and, when switch back is enabled, switches back afterward, taking about a second each way.');
					}),
					{
						name: 'Target library',
						build: (row) => row
							.addDropdown(dropdown => dropdown
								.addOption('active', 'Currently open library')
								.addOption('default', 'Always a specific library')
								.addOption('ask', 'Ask every time')
								.setValue(this.plugin.settings.libraryTargetMode)
								.onChange(async (value: LibraryTargetMode) => {
									this.plugin.settings.libraryTargetMode = value;
									await this.plugin.saveSettings();
									this.redraw();
								})),
					},
					...(s.libraryTargetMode === 'default' ? [{
						name: 'Default library',
						build: (row) => row
							.addDropdown(dropdown => {
								if (this.plugin.settings.libraries.length === 0) {
									dropdown.addOption('', 'No libraries detected yet').setDisabled(true);
								} else {
									for (const profile of this.plugin.settings.libraries) {
										dropdown.addOption(profile.path, profile.name);
									}
									dropdown.setValue(this.plugin.settings.defaultLibraryPath);
								}
								dropdown.onChange(async (value) => {
									this.plugin.settings.defaultLibraryPath = value;
									await this.plugin.saveSettings();
								});
							}),
					} satisfies SettingRow] : []),
					{
						name: 'Target folder',
						build: (row) => row
							.addDropdown(dropdown => dropdown
								.addOption('library-default', 'Each library\'s default folder')
								.addOption('ask', 'Ask every time')
								.addOption('none', 'Library root')
								.setValue(this.plugin.settings.folderTargetMode)
								.onChange(async (value: FolderTargetMode) => {
									this.plugin.settings.folderTargetMode = value;
									await this.plugin.saveSettings();
								})),
					},
					{
						name: 'Switch back after import',
						desc: 'Eagle returns to the library you had open.',
						build: (row) => row
							.addToggle(toggle => toggle
								.setValue(this.plugin.settings.restoreLibraryAfterImport)
								.onChange(async (value) => {
									this.plugin.settings.restoreLibraryAfterImport = value;
									await this.plugin.saveSettings();
								})),
					},
					{
						name: 'Library switch timeout',
						desc: 'Timeout in milliseconds (minimum 1000). A switch normally completes in about a second.',
						build: (row) => row
							.addText(text => text
								.setValue(this.plugin.settings.librarySwitchTimeoutMs.toString())
								.onChange(async (value) => {
									const timeout = Number.parseInt(value, 10);
									if (Number.isNaN(timeout) || timeout < 1000) return;
									this.plugin.settings.librarySwitchTimeoutMs = timeout;
									await this.plugin.saveSettings();
								})),
					},
					{
						name: 'Remove missing libraries on scan',
						desc: 'Scan Eagle drops libraries Eagle no longer lists that are also gone from disk. Off: they stay, marked missing, for you to remove.',
						build: (row) => row
							.addToggle(toggle => toggle
								.setValue(this.plugin.settings.pruneMissingLibrariesOnScan)
								.onChange(async (value) => {
									this.plugin.settings.pruneMissingLibrariesOnScan = value;
									await this.plugin.saveSettings();
								})),
					},
					{
						name: 'Detect libraries',
						build: (row) => row
							.addButton(button => button
								.setButtonText(SCAN_EAGLE_LABEL)
								.onClick(async () => {
									button.setDisabled(true).setButtonText('Scanning…');
									try {
										const result = await this.plugin.detectLibraries();
										new Notice(this.describeScan(result));
										this.redraw();
									} catch (error) {
										console.error('Failed to detect libraries:', error);
										new Notice('Eagle library detection failed. Check that the app is running.');
									} finally {
										button.setDisabled(false).setButtonText(SCAN_EAGLE_LABEL);
									}
								})),
					},
					...(this.plugin.missingLibraries.length > 0 ? [{
						name: 'Missing libraries',
						desc: `${this.plugin.missingLibraries.length} stored ${this.plugin.missingLibraries.length === 1 ? 'library is' : 'libraries are'} gone from Eagle and from disk. Removing them also clears their saved default folder.`,
						build: (row) => row
							.addButton(button => button
								.setButtonText('Remove all missing')
								.setClass('mod-warning')
								.onClick(async () => {
									const removed = await this.plugin.removeMissingLibraries();
									new Notice(`Removed ${removed} missing ${removed === 1 ? 'library' : 'libraries'}`);
									this.redraw();
								})),
					} satisfies SettingRow] : []),
					...s.libraries.map((profile) => this.libraryRow(profile)),
					...(s.libraries.length > 0 ? [] : [this.noteRow('libraries-none', (infoEl) => {
						infoEl.setText(`No libraries have been detected yet. Press ${SCAN_EAGLE_LABEL} to find them.`);
					})]),
				],
			},
			{
				heading: 'Image paste/drop behavior',
				rows: [
					{
						name: 'Where to store images',
						desc: 'What to do with an image when you paste or drop it',
						build: (row) => row
							.addDropdown(dropdown => dropdown
								.addOption('eagle', 'Import into Eagle (recommended)')
								.addOption('local', 'Save to vault as an attachment')
								.addOption('cloud', 'Upload to cloud provider')
								.addOption('ask', 'Ask every time')
								.setValue(this.plugin.settings.imagePasteBehavior)
								.onChange(async (value: ImagePasteBehavior) => {
									this.plugin.settings.imagePasteBehavior = value;
									await this.plugin.saveSettings();
								})),
					},
					{
						name: 'What goes into the note',
						desc: LINK_MODE_DESCRIPTIONS[this.plugin.settings.linkMode],
						build: (row) => row
							.addDropdown(dropdown => dropdown
								.addOption('photo-info', 'Photo + info — portable thumbnail')
								.addOption('photo-only', 'Photo only — portable thumbnail')
								.addOption('cmds-eagle', 'Original photo + info — registered desktops')
								.addOption('cmds-eagle-photo-only', 'Original photo only — registered desktops')
								.addOption('cmds-eagle-photo-link', 'Original photo linked to eagle — registered desktops')
								.addOption('link-only', 'Eagle link only — hyperlink text')
								.setValue(this.plugin.settings.linkMode)
								.onChange(async (value: LinkMode) => {
									this.plugin.settings.linkMode = value;
									await this.plugin.saveSettings();
									this.redraw();
								})),
					},
					{
						name: 'Thumbnail folder',
						desc: 'Vault folder that receives the copied thumbnails, named by Eagle item ID. Originals stay in Eagle. Used by the photo modes.',
						build: (row) => row
							.addText(text => text
								.setPlaceholder('attachments/eagle')
								.setValue(this.plugin.settings.vaultThumbnailDir)
								.onChange(async (value) => {
									this.plugin.settings.vaultThumbnailDir = value.trim() || 'attachments/eagle';
									await this.plugin.saveSettings();
								})),
					},
					{
						name: 'Hidden tag prefixes in card',
						desc: 'Comma-separated tag prefixes to leave out of the metadata card — they exist for tooling, not for readers.',
						build: (row) => row
							.addText(text => text
								.setPlaceholder('cli-eagle:, r2:')
								.setValue(this.plugin.settings.cardHiddenTagPrefixes.join(', '))
								.onChange(async (value) => {
									this.plugin.settings.cardHiddenTagPrefixes = value
										.split(',')
										.map(prefix => prefix.trim())
										.filter(Boolean);
									await this.plugin.saveSettings();
								})),
					},
					{
						name: 'Thumbnail wait timeout (ms)',
						desc: 'How long to wait for Eagle to generate a thumbnail before falling back to a plain deep link. Large files need more time.',
						build: (row) => row
							.addText(text => text
								.setPlaceholder('10000')
								.setValue(String(this.plugin.settings.thumbnailPollTimeoutMs))
								.onChange(async (value) => {
									const parsed = parseInt(value, 10);
									this.plugin.settings.thumbnailPollTimeoutMs = Number.isFinite(parsed) && parsed > 0
										? parsed
										: 10000;
									await this.plugin.saveSettings();
								})),
					},
					{
						name: 'Thumbnail size warning (KB)',
						desc: 'Warn when a copied thumbnail exceeds this size. Eagle skips thumbnails for small images, so the original is copied instead. Warns only — never blocks.',
						build: (row) => row
							.addText(text => text
								.setPlaceholder('2048')
								.setValue(String(this.plugin.settings.thumbnailMaxKB))
								.onChange(async (value) => {
									const parsed = parseInt(value, 10);
									this.plugin.settings.thumbnailMaxKB = Number.isFinite(parsed) && parsed > 0 ? parsed : 2048;
									await this.plugin.saveSettings();
								})),
					},
					{
						name: 'Remove staged copy after import',
						desc: 'Delete the file staged under .eagle-temp/ only after Eagle\'s copied original exists at its complete size. Turn off only when debugging.',
						build: (row) => row
							.addToggle(toggle => toggle
								.setValue(this.plugin.settings.deleteTempAfterImport)
								.onChange(async (value) => {
									this.plugin.settings.deleteTempAfterImport = value;
									await this.plugin.saveSettings();
								})),
					},
				],
			},
			{
				heading: 'Excalidraw integration',
				rows: [
					{
						name: 'Embed images in Excalidraw via cloud',
						desc: 'When you paste or drop an image onto an Excalidraw canvas, upload it to your cloud provider and embed the URL instead of saving a vault attachment. Eagle assets are resolved to the original; screenshots are uploaded as-is. Requires the Excalidraw plugin and a configured cloud provider.',
						build: (row) => row
							.addToggle(toggle => toggle
								.setValue(this.plugin.settings.excalidrawIntegration)
								.onChange(async (value) => {
									this.plugin.settings.excalidrawIntegration = value;
									await this.plugin.saveSettings();
									// Attach to any open canvases now; disabling takes effect immediately
									// because the paste/drop handlers no-op when the setting is off.
									if (value) this.plugin.scanAndAttachExcalidrawContainers();
								})),
					},
					{
						name: 'Also add pasted screenshots to Eagle',
						desc: 'When pasting a clipboard image (not already in Eagle) onto a canvas, also import it into your Eagle library (into the default folder, if set).',
						build: (row) => row
							.addToggle(toggle => toggle
								.setValue(this.plugin.settings.excalidrawImportToEagle)
								.onChange(async (value) => {
									this.plugin.settings.excalidrawImportToEagle = value;
									await this.plugin.saveSettings();
								})),
					},
				],
			},
			{
				heading: 'Search & embed',
				rows: [
					{
						name: 'Include metadata card',
						desc: 'Add the block metadata card when inserting an Eagle link. For embeds, use the link mode above.',
						build: (row) => row
							.addToggle(toggle => toggle
								.setValue(this.plugin.settings.insertThumbnail)
								.onChange(async (value) => {
									this.plugin.settings.insertThumbnail = value;
									await this.plugin.saveSettings();
								})),
					},
					{
						name: 'Items to pre-load for search',
						desc: 'How many items the search modal loads up front. Beyond this, typing falls back to Eagle\'s own keyword search, so nothing is unreachable. Eagle\'s default of 200 is too low for most libraries.',
						build: (row) => row
							.addText(text => text
								.setPlaceholder('5000')
								.setValue(String(this.plugin.settings.searchFetchLimit))
								.onChange(async (value) => {
									const parsed = Number.parseInt(value, 10);
									if (Number.isNaN(parsed) || parsed < 1) return;
									this.plugin.settings.searchFetchLimit = parsed;
									await this.plugin.saveSettings();
								})),
					},
					{
						name: 'Show thumbnails in search',
						desc: 'Show each result\'s preview from Eagle. Previews load as rows scroll into view; turn this off if the library is on a slow network drive.',
						build: (row) => row
							.addToggle(toggle => toggle
								.setValue(this.plugin.settings.searchShowThumbnails)
								.onChange(async (value) => {
									this.plugin.settings.searchShowThumbnails = value;
									await this.plugin.saveSettings();
								})),
					},
					this.searchScopeRow(),
					this.searchTypeRow(),
				],
			},
			{
				heading: 'Cloud storage provider',
				rows: [
					{
						name: 'Active cloud provider',
						desc: 'Select which cloud storage to use for image uploads',
						build: (row) => row
							.addDropdown(dropdown => dropdown
								.addOption('r2', 'Cloudflare R2')
								.addOption('imghippo', 'ImgHippo (free)')
								.addOption('s3', 'Amazon S3')
								.addOption('webdav', 'WebDAV (Synology/NAS)')
								.addOption('custom', 'Custom server')
								.setValue(this.plugin.settings.activeCloudProvider)
								.onChange(async (value: CloudProviderType) => {
									this.plugin.settings.activeCloudProvider = value;
									await this.plugin.saveSettings();
									this.redraw();
								})),
					},
				],
			},
			...this.cloudProviderSections(),
			{
				heading: 'Cross-platform sync',
				rows: [
					this.noteRow('cross-platform-about', (infoEl) => {
						infoEl.createEl('p', { text: 'Enable this to use the same vault on multiple computers (macOS/Windows).' });
						infoEl.createEl('p', { text: 'File paths will be automatically converted based on the current computer.', cls: 'cmds-eagle-muted' });
					}),
					{
						name: 'Enable cross-platform path conversion',
						desc: 'Convert file:// paths between registered computers',
						build: (row) => row
							.addToggle(toggle => toggle
								.setValue(this.plugin.settings.enableCrossPlatform)
								.onChange(async (value) => {
									this.plugin.settings.enableCrossPlatform = value;
									await this.plugin.saveSettings();
									this.redraw();
								})),
					},
					...(s.enableCrossPlatform ? this.computerRows() : []),
				],
			},
			{ rows: [this.footerRow()] },
		];
	}

	private cloudProviderSections(): SettingSection[] {
		switch (this.plugin.settings.activeCloudProvider) {
			case 'imghippo':
				return [
					{
						heading: 'ImgHippo (free image hosting)',
						rows: [
							this.noteRow('imghippo-about', (infoEl) => {
								infoEl.createEl('p', { text: 'ImgHippo is a free image hosting service. To get your API key:' });
								const ihList = infoEl.createEl('ol');
								const ihLi1 = ihList.createEl('li');
								ihLi1.appendText('Visit ');
								ihLi1.createEl('a', { text: 'imghippo.com', href: 'https://www.imghippo.com/' });
								ihLi1.appendText(' and sign up/login');
								const ihLi2 = ihList.createEl('li');
								ihLi2.appendText('Go to ');
								ihLi2.createEl('a', { text: 'Settings page', href: 'https://www.imghippo.com/settings' });
								ihList.createEl('li', { text: 'Copy your API key and paste it below' });
							}),
							{
								name: 'API key',
								desc: 'Your ImgHippo API key from the settings page',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('Your ImgHippo API key')
										.setValue(this.plugin.settings.cloudProviders.imghippo.apiKey)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.imghippo.apiKey = value.trim();
											this.plugin.settings.cloudProviders.imghippo.enabled = !!value.trim();
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'Test connection',
								desc: 'Verify API key is valid',
								build: (row) => row
									.addButton(button => button
										.setButtonText('Test')
										.onClick(async () => {
											const config = this.plugin.settings.cloudProviders.imghippo;
											if (!config.apiKey) {
												new Notice('Please enter an API key first');
												return;
											}
											new Notice('✓ ImgHippo API key configured');
										})),
							},
						],
					},
				];
			case 'r2':
				return [
					{
						heading: 'Cloudflare R2',
						rows: [
							this.noteRow('r2-about', (infoEl) => {
								infoEl.createEl('p', { text: 'Cloudflare R2 requires a Worker for uploads. Setup:' });
								const r2List = infoEl.createEl('ol');
								r2List.createEl('li', { text: 'Create an R2 bucket in Cloudflare dashboard' });
								r2List.createEl('li', { text: 'Deploy the Eagle cloud Worker (see plugin docs)' });
								r2List.createEl('li', { text: 'Copy Worker URL and API key below' });
							}),
							{
								name: 'Worker URL',
								desc: 'Cloudflare Worker URL (must end with .workers.dev)',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('https://eagle-uploader.xxx.workers.dev')
										.setValue(this.plugin.settings.cloudProviders.r2.workerUrl)
										.onChange(async (value) => {
											let url = value.trim();
											if (url && !url.startsWith('http')) {
												url = 'https://' + url;
											}
											url = url.replace(/\/$/, '');
											this.plugin.settings.cloudProviders.r2.workerUrl = url;
											this.plugin.settings.cloudProviders.r2.enabled = !!(url && this.plugin.settings.cloudProviders.r2.apiKey);
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'API key',
								desc: 'Value of `API_KEY` from Cloudflare Worker variables',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('your-api-key-here')
										.setValue(this.plugin.settings.cloudProviders.r2.apiKey)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.r2.apiKey = value.trim();
											this.plugin.settings.cloudProviders.r2.enabled = !!(this.plugin.settings.cloudProviders.r2.workerUrl && value.trim());
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'Public URL',
								desc: 'R2 bucket public URL (starts with pub-)',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('https://pub-xxx.r2.dev')
										.setValue(this.plugin.settings.cloudProviders.r2.publicUrl)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.r2.publicUrl = value.trim().replace(/\/$/, '');
											await this.plugin.saveSettings();
										})),
							},
						],
					},
				];
			case 's3':
				return [
					{
						heading: 'Amazon S3',
						rows: [
							{
								name: 'Endpoint',
								desc: 'S3-compatible endpoint URL',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('https://s3.amazonaws.com')
										.setValue(this.plugin.settings.cloudProviders.s3.endpoint)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.s3.endpoint = value.trim();
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'Region',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('us-east-1')
										.setValue(this.plugin.settings.cloudProviders.s3.region)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.s3.region = value.trim();
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'Bucket',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('my-bucket')
										.setValue(this.plugin.settings.cloudProviders.s3.bucket)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.s3.bucket = value.trim();
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'Access key ID',
								build: (row) => row
									.addText(text => text
										.setValue(this.plugin.settings.cloudProviders.s3.accessKeyId)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.s3.accessKeyId = value.trim();
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'Secret access key',
								build: (row) => row
									.addText(text => text
										.setValue(this.plugin.settings.cloudProviders.s3.secretAccessKey)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.s3.secretAccessKey = value.trim();
											this.plugin.settings.cloudProviders.s3.enabled = !!(
												this.plugin.settings.cloudProviders.s3.endpoint &&
												this.plugin.settings.cloudProviders.s3.accessKeyId &&
												value.trim()
											);
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'Public URL (optional)',
								desc: 'Custom public URL for accessing uploaded files',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('https://cdn.example.com')
										.setValue(this.plugin.settings.cloudProviders.s3.publicUrl)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.s3.publicUrl = value.trim();
											await this.plugin.saveSettings();
										})),
							},
						],
					},
				];
			case 'webdav':
				return [
					{
						heading: 'WebDAV',
						rows: [
							this.noteRow('webdav-about', (infoEl) => {
								infoEl.setText('Works with Synology NAS, Nextcloud, ownCloud, or any WebDAV server.');
							}),
							{
								name: 'Server URL',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('https://nas.example.com/webdav')
										.setValue(this.plugin.settings.cloudProviders.webdav.serverUrl)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.webdav.serverUrl = value.trim();
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'Username',
								build: (row) => row
									.addText(text => text
										.setValue(this.plugin.settings.cloudProviders.webdav.username)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.webdav.username = value.trim();
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'Password',
								build: (row) => row
									.addText(text => text
										.setValue(this.plugin.settings.cloudProviders.webdav.password)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.webdav.password = value;
											this.plugin.settings.cloudProviders.webdav.enabled = !!(
												this.plugin.settings.cloudProviders.webdav.serverUrl &&
												this.plugin.settings.cloudProviders.webdav.username &&
												value
											);
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'Upload path',
								desc: 'Directory path for uploads',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('/eagle-uploads')
										.setValue(this.plugin.settings.cloudProviders.webdav.uploadPath)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.webdav.uploadPath = value.trim() || '/eagle-uploads';
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'Public URL',
								desc: 'Public URL prefix for accessing uploaded files',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('https://public.example.com')
										.setValue(this.plugin.settings.cloudProviders.webdav.publicUrl)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.webdav.publicUrl = value.trim();
											await this.plugin.saveSettings();
										})),
							},
						],
					},
				];
			case 'custom':
				return [
					{
						heading: 'Custom server',
						rows: [
							this.noteRow('custom-about', (infoEl) => {
								infoEl.setText('Configure a custom upload endpoint. Server should accept multipart/form-data with "file" field.');
							}),
							{
								name: 'Upload URL',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('https://your-server.com/upload')
										.setValue(this.plugin.settings.cloudProviders.custom.uploadUrl)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.custom.uploadUrl = value.trim();
											this.plugin.settings.cloudProviders.custom.enabled = !!value.trim();
											await this.plugin.saveSettings();
										})),
							},
							{
								name: 'Public URL',
								desc: 'Base URL for accessing uploaded files',
								build: (row) => row
									.addText(text => text
										.setPlaceholder('https://cdn.your-server.com')
										.setValue(this.plugin.settings.cloudProviders.custom.publicUrl)
										.onChange(async (value) => {
											this.plugin.settings.cloudProviders.custom.publicUrl = value.trim();
											await this.plugin.saveSettings();
										})),
							},
						],
					},
				];
			default:
				return [];
		}
	}

	private libraryRow(profile: EagleLibraryProfile): SettingRow {
		const isMissing = this.plugin.missingLibraries.includes(normalizeLibraryPath(profile.path));
		return {
			id: profile.path,
			name: profile.name,
			aliases: [profile.path],
			build: (row) => {
				row.setDesc(createFragment(fragment => {
					if (isMissing) {
						fragment.createDiv({
							text: 'Missing — Eagle no longer lists it and the folder is gone.',
							cls: 'cmds-eagle-missing-note',
						});
					}
					fragment.createDiv({ text: `Default folder: ${profile.defaultFolderPath || 'library root'}` });
					fragment.createDiv({ text: profile.path, cls: 'setting-item-description' });
				}));
				if (isMissing) {
					row.setClass('cmds-eagle-library-missing');
				} else {
					row.addButton(button => button
						.setButtonText('Choose folder')
						.onClick(async () => {
							await this.plugin.setDefaultFolderForLibrary(profile.path);
							this.redraw();
						}));
				}
				if (profile.defaultFolderId) {
					row.addExtraButton(button => button
						.setIcon('x')
						.setTooltip('Clear default folder')
						.onClick(async () => {
							await this.plugin.clearDefaultFolderForLibrary(profile.path);
							this.redraw();
						}));
				}
				row.addExtraButton(button => button
					.setIcon('trash-2')
					.setTooltip(`Remove ${profile.name} from this list`)
					.onClick(async () => {
						await this.plugin.removeLibrary(profile.path);
						this.redraw();
					}));
			},
		};
	}

	private searchScopeRow(): SettingRow {
		const scopes: { key: SearchScope; label: string }[] = [
			{ key: 'name', label: 'Name' },
			{ key: 'tags', label: 'Tags' },
			{ key: 'annotation', label: 'Notes' },
			{ key: 'folders', label: 'Folders' },
		];
		return {
			name: 'Default search scope',
			build: (row) => {
				const buttons = row.controlEl.createDiv({ cls: 'cmdspace-eagle-settings-filter-buttons' });
				for (const { key, label } of scopes) {
					const btn = buttons.createEl('button', { text: label, cls: 'cmdspace-eagle-settings-filter-btn' });
					btn.toggleClass('is-active', this.plugin.settings.searchScope.includes(key));
					btn.addEventListener('click', () => {
						const { settings } = this.plugin;
						if (!settings.searchScope.includes(key)) settings.searchScope.push(key);
						else if (settings.searchScope.length > 1) settings.searchScope = settings.searchScope.filter(s => s !== key);
						btn.toggleClass('is-active', settings.searchScope.includes(key));
						void this.plugin.saveSettings();
					});
				}
			},
		};
	}

	private searchTypeRow(): SettingRow {
		const types: { label: string; extensions: readonly string[] }[] = [
			{ label: 'Images', extensions: SUPPORTED_IMAGE_EXTENSIONS },
			{ label: 'Videos', extensions: SUPPORTED_VIDEO_EXTENSIONS },
			{ label: 'Documents', extensions: SUPPORTED_DOCUMENT_EXTENSIONS },
		];
		return {
			name: 'Default file types',
			build: (row) => {
				const buttons = row.controlEl.createDiv({ cls: 'cmdspace-eagle-settings-filter-buttons' });
				const hasAll = (extensions: readonly string[]) => extensions.every(ext => this.plugin.settings.searchFileTypes.includes(ext));
				const drawn = types.map(({ label, extensions }) => {
					const btn = buttons.createEl('button', { text: label, cls: 'cmdspace-eagle-settings-filter-btn' });
					btn.addEventListener('click', () => {
						const { settings } = this.plugin;
						const others = settings.searchFileTypes.filter(ext => !extensions.includes(ext));
						settings.searchFileTypes = hasAll(extensions)
							? others
							: [...settings.searchFileTypes, ...extensions.filter(ext => !settings.searchFileTypes.includes(ext))];
						// searching no type at all would find nothing
						if (settings.searchFileTypes.length === 0) settings.searchFileTypes = [...SUPPORTED_IMAGE_EXTENSIONS];
						showActive();
						void this.plugin.saveSettings();
					});
					return { btn, extensions };
				});
				const showActive = () => drawn.forEach(({ btn, extensions }) => btn.toggleClass('is-active', hasAll(extensions)));
				showActive();
			},
		};
	}

	private computerRows(): SettingRow[] {
		const currentPlatform = process.platform as PlatformType;
		const currentUsername = this.detectCurrentUsername();
		return [
			{
				name: 'Auto-convert paths on file open',
				desc: 'Automatically convert cross-platform paths when opening a note',
				build: (row) => row
					.addToggle(toggle => toggle
						.setValue(this.plugin.settings.autoConvertCrossPlatformPaths)
						.onChange(async (value) => {
							this.plugin.settings.autoConvertCrossPlatformPaths = value;
							await this.plugin.saveSettings();
						})),
			},
			{
				name: 'Conversion mode',
				desc: 'Render-only remaps images as they are displayed and never edits the note — safe when several machines share the vault. Modify source rewrites the note itself.',
				build: (row) => row
					.addDropdown(dropdown => dropdown
						.addOption('render-only', 'Render only (recommended)')
						.addOption('modify-source', 'Modify note source')
						.setValue(this.plugin.settings.crossPlatformConversionMode)
						.onChange(async (value) => {
							this.plugin.settings.crossPlatformConversionMode = value as CrossPlatformConversionMode;
							await this.plugin.saveSettings();
						})),
			},
			{
				name: 'Add current computer',
				desc: `Detected: ${currentPlatform === 'darwin' ? 'macOS' : 'Windows'} / ${currentUsername}`,
				build: (row) => row
					.addButton(button => button
						.setButtonText('Add')
						.onClick(async () => {
							const existingIndex = this.plugin.settings.computers.findIndex(
								c => c.platform === currentPlatform && c.username === currentUsername
							);

							if (existingIndex >= 0) {
								new Notice('This computer is already registered');
								return;
							}

							const newProfile: ComputerProfile = {
								id: `${currentPlatform}-${currentUsername}-${Date.now()}`,
								name: currentPlatform === 'darwin' ? `Mac (${currentUsername})` : `Windows (${currentUsername})`,
								platform: currentPlatform,
								username: currentUsername,
								subPath: '',
								eagleLibraryPath: '',
								isCurrentComputer: true,
							};

							// The marker only disambiguates duplicate profiles for this OS account.
							for (const profile of this.plugin.settings.computers) {
								if (profile.platform === currentPlatform && profile.username === currentUsername) {
									profile.isCurrentComputer = false;
								}
							}
							this.plugin.settings.computers.push(newProfile);
							await this.plugin.saveSettings();
							this.redraw();
							new Notice('Current computer added');
						})),
			},
			...(this.plugin.settings.computers.length > 0
				? [this.noteRow('computers', (el) => this.drawComputers(el, currentPlatform, currentUsername))]
				: []),
		];
	}

	private drawComputers(containerEl: HTMLElement, currentPlatform: PlatformType, currentUsername: string): void {
		const listContainer = containerEl.createDiv({ cls: 'cmdspace-eagle-computer-list' });

		listContainer.createDiv({
			text: 'Registered computers',
			cls: 'cmdspace-eagle-computer-list-title'
		});

		const currentComputer = findCurrentComputer(
			this.plugin.settings.computers,
			currentPlatform,
			currentUsername
		);

		for (const computer of this.plugin.settings.computers) {
			const isCurrentComputer = computer.id === currentComputer?.id;

			const computerEl = listContainer.createDiv({ cls: 'cmdspace-eagle-computer-item' });
			if (isCurrentComputer) {
				computerEl.addClass('is-current');
			}

			const headerRow = computerEl.createDiv({ attr: { style: 'display: flex; justify-content: space-between; align-items: center; width: 100%;' } });

			const infoDiv = headerRow.createDiv({ attr: { style: 'flex: 1;' } });
			const platformIcon = computer.platform === 'darwin' ? '🍎' : '🪟';
			infoDiv.createDiv({
				text: `${platformIcon} ${computer.name}`,
				attr: { style: 'font-weight: 500;' }
			});
			infoDiv.createDiv({
				text: `${computer.platform === 'darwin' ? 'macOS' : 'Windows'} • ${computer.username}${isCurrentComputer ? ' (current)' : ''}`,
				attr: { style: 'font-size: 12px; color: var(--text-muted);' }
			});

			const deleteBtn = headerRow.createEl('button', { text: '×', cls: 'cmdspace-eagle-computer-delete' });

			const rootContainer = computerEl.createDiv({ attr: { style: 'margin-top: 8px; width: 100%;' } });
			rootContainer.createEl('label', {
				text: 'Eagle library root on this computer (absolute path)',
				attr: { style: 'font-size: 11px; color: var(--text-muted); display: block; margin-bottom: 4px;' }
			});
			const rootInput = rootContainer.createEl('input', {
				type: 'text',
				value: profileLibraryRoot(computer) || '',
				placeholder: computer.platform === 'darwin'
					? 'e.g., /Volumes/Assets/My Library.library'
					: 'e.g., Z:\\My Library.library or \\\\NAS\\Assets\\My Library.library',
				attr: { style: 'width: 100%; padding: 4px 8px; border-radius: 4px; border: 1px solid var(--background-modifier-border);' }
			});
			rootInput.addEventListener('change', () => { void (async () => {
				const value = rootInput.value.trim();
				if (value && !isAbsolutePath(value)) {
					new Notice('Enter an absolute path: /Volumes/…, Z:\\… or \\\\NAS\\share\\…');
					rootInput.value = profileLibraryRoot(computer) || '';
					return;
				}
				const idx = this.plugin.settings.computers.findIndex(c => c.id === computer.id);
				if (idx >= 0) {
					this.plugin.settings.computers[idx].eagleLibraryPath = value;
					await this.plugin.saveSettings();
				}
			})(); });

			const matchesRuntimeIdentity = computer.platform === currentPlatform
				&& computer.username === currentUsername;
			if (matchesRuntimeIdentity && !isCurrentComputer) {
				const claimBtn = computerEl.createEl('button', {
					text: 'Set as this computer',
					attr: { style: 'margin-top: 8px; font-size: 11px;' }
				});
				claimBtn.addEventListener('click', () => { void (async () => {
					for (const profile of this.plugin.settings.computers) {
						if (profile.platform === currentPlatform && profile.username === currentUsername) {
							profile.isCurrentComputer = profile.id === computer.id;
						}
					}
					await this.plugin.saveSettings();
					this.redraw();
					new Notice(`Now treating "${computer.name}" as this computer`);
				})(); });
			}

			deleteBtn.addEventListener('click', () => { void (async () => {
				this.plugin.settings.computers = this.plugin.settings.computers.filter(c => c.id !== computer.id);
				await this.plugin.saveSettings();
				this.redraw();
				new Notice('Computer removed');
			})(); });
		}
	}

	/** A row of text, or of anything else that needs the full width. */
	private noteRow(id: string, write: (el: HTMLElement) => void): SettingRow {
		return {
			id,
			name: '',
			note: true,
			build: (row) => write(row.setClass('cmds-eagle-note').descEl.createDiv({ cls: 'cmds-eagle-info-block' })),
		};
	}

	private footerRow(): SettingRow {
		return this.noteRow('footer', (noteEl) => {
			const footerEl = noteEl.createDiv({ cls: 'cmds-eagle-footer' });
			footerEl.createDiv({ text: `CMDS Eagle v${this.plugin.manifest.version}`, cls: 'cmds-eagle-footer-version' });
			const linksEl = footerEl.createDiv();
			linksEl.createSpan({ text: 'CMDSPACE' });
			linksEl.appendText(' ');
			const eduLink = linksEl.createEl('a', { text: 'Education', href: 'https://class.cmdspace.kr/' });
			eduLink.setAttr('target', '_blank');
			linksEl.createSpan({ text: ' · ' });
			const ytLink = linksEl.createEl('a', { text: 'YouTube', href: 'https://www.youtube.com/@cmdspace' });
			ytLink.setAttr('target', '_blank');
			linksEl.createSpan({ text: ' · ' });
			const ghLink = linksEl.createEl('a', { text: 'GitHub', href: 'https://github.com/johnfkoo951/cmds-eagle' });
			ghLink.setAttr('target', '_blank');
		});
	}

	private detectCurrentUsername(): string {
		try {
			return userInfo().username;
		} catch {
			// Fall back to the vault path for older desktop runtimes.
		}

		const adapter = this.app.vault.adapter as { basePath?: string };
		const vaultPath = adapter.basePath || '';
		const platform = String(process.platform);

		if (platform === 'darwin') {
			const match = vaultPath.match(/^\/Users\/([^/]+)/);
			if (match) return match[1];
		} else if (platform === 'win32') {
			const match = vaultPath.match(/^[A-Za-z]:[/\\]Users[/\\]([^/\\]+)/i);
			if (match) return match[1];
		}

		return 'unknown';
	}
}
