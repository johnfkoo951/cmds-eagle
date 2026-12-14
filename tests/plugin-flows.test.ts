import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Run after `npm run build`. Exercise the distributed plugin, with no vault,
// external upload, clipboard, or real Eagle library involved.
const require = createRequire(import.meta.url);
class File {
	path = 'a.md';
	basename = 'a';
	stat = { size: 16 };
}
function setup(text: string) {
	const notes = new Map([[new File(), text]]);
	const [note] = notes.keys();
	const image = Object.assign(new File(), { path: 'img.png', basename: 'img', extension: 'png' });
	const notices: string[] = [];
	const events = { writes: 0, trashed: 0, recovery: [] as string[] };
	class Modal {
		open() {
			if (this.links) events.recovery = this.links;
			else queueMicrotask(() => this.resolvePromise(true));
		}
	}
	const obsidian = {
		TFile: File, Plugin: class {}, PluginSettingTab: class {}, FuzzySuggestModal: class {}, Modal,
		Notice: class { constructor(message: string) { notices.push(message); } },
	};
	const module = { exports: {} };
	runInNewContext(readFileSync(new URL('../main.js', import.meta.url), 'utf8'), {
		module, console, process, require: (name: string) => name === 'obsidian' ? obsidian : name === 'electron' ? {} : require(name),
	});
	const plugin = Object.create(module.exports.default.prototype);
	plugin.app = {
		workspace: { getActiveFile: () => note },
		fileManager: { trashFile: () => events.trashed++ },
		vault: {
			getMarkdownFiles: () => [...notes.keys()],
			read: async file => notes.get(file),
			process: async (file, transform) => {
				const next = transform(notes.get(file));
				notes.set(file, next);
				events.writes++;
			},
		},
		metadataCache: {
			getFirstLinkpathDest: () => image,
			getFileCache: () => ({ embeds: [{ link: 'img.png', original: '![[img.png]]', position: { start: { offset: 0 } } }] }),
		},
	};
	plugin.settings = { vaultThumbnailDir: 'thumbs', linkMode: 'link-only' };
	plugin.api = { isConnected: async () => true, addFromPath: async () => ({ success: true, itemId: 'TEST' }), getActiveLibrary: async () => null };
	plugin.runInTargetLibrary = callback => callback();
	plugin.waitForImportedItem = async () => ({ id: 'TEST' });
	plugin.waitForImportedOriginal = async () => '/mock/img.png';
	plugin.buildEmbedForItem = async () => '[img](eagle://item/TEST)';
	plugin.getAbsolutePath = path => path;
	plugin.getActiveCloudProviderName = () => 'mock';
	return { plugin, note, notes, notices, events };
}

test('migration keeps originals and skips a stale note without dropping a valid reference elsewhere', async () => {
	const stale = 'new line\n![[img.png]]';
	const { plugin, note, notes, events, notices } = setup(stale);
	const other = Object.assign(new File(), { path: 'b.md' });
	notes.set(other, '![[img.png]]');
	await plugin.migrateLocalImagesToEagle('note');
	assert.equal(notes.get(note), stale);
	assert.equal(notes.get(other), '[img](eagle://item/TEST)');
	assert.equal(events.writes, 1);
	assert.equal(events.trashed, 0);
	assert.match(notices.at(-1), /1\/2/);
});

test('cloud conversion preserves prose and concurrent edits and only replaces the embed', async () => {
	const original = 'img.png\n![asset](img.png)';
	const { plugin, notes, note } = setup(original);
	plugin.getActiveCloudProvider = () => ({ upload: async () => {
		notes.set(note, `${original}\nnew text`);
		return { success: true, publicUrl: 'https://example.org/image.png' };
	} });
	await plugin.uploadAllImagesToCloud();
	assert.equal(notes.get(note), 'img.png\n![asset](https://example.org/image.png)\nnew text');
});

test('deleted embeds are not restored; a recovery modal receives the upload', async () => {
	const { plugin, notes, note, events } = setup('![asset](img.png)');
	plugin.getActiveCloudProvider = () => ({ upload: async () => {
		notes.set(note, 'removed');
		return { success: true, publicUrl: 'https://example.org/image.png' };
	} });
	await plugin.uploadAllImagesToCloud();
	assert.equal(events.writes, 0);
	assert.equal(events.recovery[0], '![asset](https://example.org/image.png)');
});

test('offline deep links are unverified, never reported healthy', async () => {
	const { plugin, notices } = setup('[img](eagle://item/TEST)');
	await plugin.verifyEagleLinks();
	assert.match(notices.at(-1), /1 not fully verified/);
});

test('API failure is not evidence of deletion', async () => {
	const { plugin, notices } = setup('[img](eagle://item/TEST)');
	plugin.api.getActiveLibrary = async () => ({ path: '/Mock.library' });
	plugin.api.getItemInfo = async () => null;
	await plugin.verifyEagleLinks();
	assert.match(notices.at(-1), /0 missing, 0 renamed, 1 not fully verified/);
});
