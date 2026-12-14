import { webUtils } from 'electron';

/**
 * The filesystem path of a file dropped from outside Obsidian, or '' when it has
 * none (a browser image, a synthetic File).
 *
 * Electron 32 removed `File.path`; `webUtils.getPathForFile` replaces it. The
 * fallback keeps older Obsidian installers working.
 */
export function droppedFilePath(file: File): string {
	try {
		const path = webUtils?.getPathForFile(file);
		if (path) return path;
	} catch {
		// Not a file backed by the filesystem.
	}
	return (file as File & { path?: string }).path ?? '';
}
