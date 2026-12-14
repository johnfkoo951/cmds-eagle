// Facts about where Eagle keeps an item on disk, kept free of Obsidian imports
// so they can be tested directly.
//
// Every item lives in its own folder named after its id:
//
//   <Library>.library/images/<ID>.info/<name>.<ext>             the original
//   <Library>.library/images/<ID>.info/<name>_thumbnail.png     Eagle's preview
//   <Library>.library/images/<ID>.info/metadata.json
//
// The folder is stable for the life of the item. The file names inside it follow
// the item's name and change when the item is renamed in Eagle.

const THUMBNAIL_SUFFIX = /_thumbnail\.png$/i;
const METADATA_FILE = 'metadata.json';

/**
 * Formats Chromium draws in an `<img>`. Eagle accepts many more (TIFF, HEIC,
 * PSD, PDF, video …); for those the only thing Obsidian can show is the PNG
 * preview Eagle generates next to the original.
 */
const BROWSER_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
	'png', 'apng', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico',
]);

export function isBrowserRenderableImage(ext: string): boolean {
	return BROWSER_IMAGE_EXTENSIONS.has(ext.replace(/^\./, '').toLowerCase());
}

export function extensionOf(path: string): string {
	const match = path.match(/\.([A-Za-z0-9]+)$/);
	return match ? match[1].toLowerCase() : '';
}

export function isThumbnailFileName(name: string): boolean {
	return THUMBNAIL_SUFFIX.test(name);
}

/**
 * True for a file inside an Eagle library item folder. Text that is already
 * Markdown (`![…](…)`) is excluded so pasting an existing embed stays untouched.
 */
export function isEagleLibraryPath(text: string): boolean {
	if (/[\r\n]/.test(text)) return false;
	const path = text.replace(/\\/g, '/');
	if (!/^(?:file:\/\/|\/|[A-Za-z]:\/)/.test(path)) return false;
	const info = parseEagleInfoPath(path);
	return !!info && /\.[a-z0-9]+$/i.test(info.fileName);
}

export interface EagleInfoPath {
	/** `<Library>.library/images/<ID>.info`, forward slashes, no trailing separator. */
	dir: string;
	itemId: string;
	/** The file the path names inside the item folder. */
	fileName: string;
}

/** Splits a path that points at one file inside an Eagle item folder. */
export function parseEagleInfoPath(path: string): EagleInfoPath | null {
	const normalized = path.replace(/\\/g, '/');
	const match = normalized.match(/^(.*\.library\/images\/([A-Za-z0-9]+)\.info)\/([^/]+)$/);
	if (!match) return null;
	return { dir: match[1], itemId: match[2], fileName: match[3] };
}

export interface EagleItemMetadata {
	name: string;
	ext: string;
	isDeleted?: boolean;
}

/**
 * The file inside an item folder that now plays the role `linkedFileName` used
 * to play. A link to the preview stays a link to the preview, and a link to the
 * original stays a link to the original. Without that, following a rename would
 * turn the preview of a PDF into a link to the PDF itself, which an `<img>` cannot
 * draw.
 *
 * Returns null when nothing in the folder fits. The caller then leaves the link
 * as it is rather than pointing it at something else.
 */
export function currentFileNameFor(
	linkedFileName: string,
	metadata: EagleItemMetadata,
	folderEntries: readonly string[]
): string | null {
	if (!metadata.name || metadata.isDeleted) return null;

	const wantsThumbnail = isThumbnailFileName(linkedFileName);
	const expected = wantsThumbnail
		? `${metadata.name}_thumbnail.png`
		: `${metadata.name}.${metadata.ext}`;

	// macOS stores names in whatever Unicode form they were written in, so a
	// Korean name read from metadata.json may not be byte-equal to the folder entry.
	const nfc = (value: string) => value.normalize('NFC');
	const exact = folderEntries.find(entry => nfc(entry) === nfc(expected));
	if (exact) return exact;

	// Eagle sanitises characters a filesystem rejects, so the name on disk can
	// differ from the item name. Fall back to the only file that plays the role.
	const sameRole = folderEntries.filter(entry =>
		entry !== METADATA_FILE
		&& !entry.startsWith('.')
		&& isThumbnailFileName(entry) === wantsThumbnail
	);
	const candidates = wantsThumbnail ? sameRole : sameRole.filter(entry => extensionOf(entry) === metadata.ext.toLowerCase());
	return candidates.length === 1 ? candidates[0] : null;
}

/** File name without its extension, as Eagle shows it. */
export function stemOf(fileName: string): string {
	const withoutThumbnail = fileName.replace(THUMBNAIL_SUFFIX, '');
	if (withoutThumbnail !== fileName) return withoutThumbnail;
	const dot = fileName.lastIndexOf('.');
	return dot > 0 ? fileName.slice(0, dot) : fileName;
}

export interface DropPlan<T> {
	/** Files that already live in an Eagle library: link the existing item. */
	eaglePaths: string[];
	/** Files from anywhere else that the capture settings will import. */
	capture: T[];
}

/**
 * Decides what a drop into the editor does, synchronously, because the editor
 * only lets a handler claim the event before its first await.
 *
 * A file dragged out of Eagle is already in the library, so it is linked and not
 * imported a second time. Importing it again made Eagle offer to discard the
 * duplicate, and keeping the existing item left the note pointing at the id that
 * was discarded.
 *
 * Returns null when the drop should be left to Obsidian: nothing qualifies, or
 * some file is neither from Eagle nor capturable. Claiming a mixed drop would
 * silently lose the files this plugin does not handle.
 */
export function planDrop<T>(
	files: readonly T[],
	pathOf: (file: T) => string,
	isCapturable: (file: T) => boolean
): DropPlan<T> | null {
	const plan: DropPlan<T> = { eaglePaths: [], capture: [] };

	for (const file of files) {
		const path = pathOf(file);
		if (path && isEagleLibraryPath(path)) {
			plan.eaglePaths.push(path);
		} else if (isCapturable(file)) {
			plan.capture.push(file);
		} else {
			return null;
		}
	}

	return plan.eaglePaths.length + plan.capture.length > 0 ? plan : null;
}
