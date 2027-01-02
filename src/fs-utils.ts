import { promises } from 'fs';

/**
 * Explicitly-typed view over the Node fs surface this plugin uses.
 * Keeps every call site fully typed even in analysis environments that
 * cannot resolve the 'fs' module types (they see `promises` as `any`).
 */
export interface FsStatsLike {
	size: number;
	isFile(): boolean;
}

export interface FsPromisesLike {
	readFile(path: string): Promise<Uint8Array<ArrayBuffer>>;
	readFile(path: string, encoding: 'utf8'): Promise<string>;
	readdir(path: string): Promise<string[]>;
	stat(path: string): Promise<FsStatsLike>;
	unlink(path: string): Promise<void>;
}

// Node's own type allows for shared memory, which a file read never returns.
export const fsp = promises as unknown as FsPromisesLike;
