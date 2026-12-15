/** Rules are scoped to one Eagle library. No implicit changes to other libraries. */
export interface CaptureRule {
	vaultFolder: string;
	library: string;
	folderId: string;
	folderName?: string;
}

const normalized = (path: string) => path.normalize('NFC').replace(/\\/g, '/').replace(/\/+$/, '');

export function captureFolder(note: string, library: string, rules: CaptureRule[]): string | undefined {
	const source = normalized(note);
	const target = normalized(library);
	let best = -1;
	let selected: string | undefined;
	for (const rule of rules) {
		if (target !== normalized(rule.library)) continue;
		const prefix = normalized(rule.vaultFolder);
		if (prefix && !source.startsWith(prefix + '/')) continue;
		if (prefix.length <= best) continue;
		best = prefix.length;
		selected = rule.folderId;
	}
	return selected;
}

/** Opt-in portable previews live in a reserved subfolder. Other thumbnails
 * must not turn into full originals just because the plugin is enabled. */
export function portableItemId(path: string, thumbnailRoot: string): string | null {
	const prefix = normalized(thumbnailRoot) + '/portable/';
	const local = normalized(path);
	if (!local.startsWith(prefix)) return null;
	return local.slice(prefix.length).match(/^([a-z0-9]+)\.[a-z0-9]+$/i)?.[1] ?? null;
}

/** Exclude code examples before applying the same reference parser as Verify. */
export function sourceForAssetScan(source: string): string {
	let fence = '';
	return source.replace(/<!--[^]*?-->/g, '').split('\n').map(line => {
		const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
		if (fence) {
			if (marker && marker[1].startsWith(fence) && !line.slice(marker[0].length).trim()) fence = '';
			return '';
		}
		if (marker) {
			fence = marker[1];
			return '';
		}
		return line.replace(/(`+).*?\1/g, '');
	}).join('\n');
}

export type AssetStatus = 'available' | 'missing' | 'renamed' | 'unverified';

export function classifyFile(check: { exists: boolean; libraryOnline: boolean; replacement: boolean }): AssetStatus {
	if (check.exists) return 'available';
	if (!check.libraryOnline) return 'unverified';
	return check.replacement ? 'renamed' : 'missing';
}
