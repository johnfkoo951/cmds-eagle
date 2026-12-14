// Obsidian provides Electron at runtime, but this project does not depend on
// Electron's typings. Declare only the part the plugin uses.
declare module 'electron' {
	/** Electron ≥ 29. Optional because older Obsidian installers ship older Electron. */
	export const webUtils: { getPathForFile(file: File): string } | undefined;
}
