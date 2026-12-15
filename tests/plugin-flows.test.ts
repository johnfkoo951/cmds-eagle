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
		constructor(app) { this.app = app; }
		open() {
			if (this.app?.onDialog) return this.app.onDialog(this);
			if (this.links) events.recovery = this.links;
			else queueMicrotask(() => this.resolvePromise(true));
		}
	}
	const obsidian = {
		Platform: { resourcePathPrefix: 'app://mock' }, TFile: File, Plugin: class {}, PluginSettingTab: class {}, FuzzySuggestModal: class {}, Modal,
		Notice: class { constructor(message: string) { notices.push(message); } },
	};
	const module = { exports: {} };
	runInNewContext(readFileSync(new URL('../main.js', import.meta.url), 'utf8'), {
		module, console, process, window: { setTimeout, clearTimeout }, require: (name: string) => name === 'obsidian' ? obsidian : name === 'electron' ? {} : require(name),
	});
	const plugin = new module.exports.default();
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

test('smart capture routes only new imports; unavailable destinations cancel before writing', async () => {
	const { plugin } = setup('');
	delete plugin.runInTargetLibrary;
	plugin.api.getActiveLibrary = async () => ({ path: '/Art.library' });
	plugin.settings.captureRules = [{ library: '/Art.library', vaultFolder: 'Courses', folderId: 'MATCH' }];
	plugin.settings.folderTargetMode = 'library-default';
	plugin.getFlatFolders = async () => [{ id: 'MATCH' }];
	plugin.profileForActiveLibrary = async () => null;
	assert.equal(await plugin.runInTargetLibrary(id => id, 'Courses/a.md'), 'MATCH');
	assert.equal(await plugin.runInTargetLibrary(id => id), undefined);
	plugin.getFlatFolders = async () => [];
	assert.equal(await plugin.runInTargetLibrary(() => assert.fail('unexpected write'), 'Courses/a.md'), null);
	plugin.settings.folderTargetMode = 'ask';
	plugin.promptForFolder = async () => ({ kind: 'folder', folderId: 'MANUAL' });
	assert.equal(await plugin.runInTargetLibrary(id => id, 'Courses/a.md'), 'MANUAL');
});

test('portable desktop image falls back on load error without overwriting a reused image', async () => {
	const { plugin } = setup('');
	plugin.settings.libraries = [];
	plugin.api.getLibraryPath = async () => '/Art.library';
	plugin.currentEagleFile = async () => ({ fileName: 'new name.png' });
	const fallback = 'app://mock/vault/thumbs/portable/A.png';
	let src = fallback;
	let onError;
	const img = { getAttribute: () => src, setAttribute: (_, value) => { src = value; }, addEventListener: (_, handler) => { onError = handler; } };
	await plugin.displayPortableOriginal(img, fallback, 'A');
	assert.match(src, /A.info\/new%20name.png$/);
	onError();
	assert.equal(src, fallback);
	await plugin.displayPortableOriginal(img, fallback, 'A');
	src = 'another image';
	onError();
	assert.equal(src, 'another image');
});

test('asset browser commands select the cursor ID, exclude the source note and never switch libraries', async () => {
	const { plugin, note, notes } = setup('');
	const commands = new Map();
	plugin.loadSettings = async () => {};
	plugin.addCommand = cmd => commands.set(cmd.id, cmd);
	for (const key of ['registerEvent', 'registerMarkdownPostProcessor', 'addSettingTab', 'observeRenderedImages', 'addRibbonIcon', 'registerExcalidrawIntegration']) plugin[key] = () => {};
	plugin.app.workspace.on = plugin.app.vault.on = () => {};
	await plugin.onload();
	plugin.settings.libraries = [];
	plugin.api.getLibraryPath = async () => null;
	plugin.api.switchLibrary = () => assert.fail('unexpected library switch');
	const other = Object.assign(new File(), { path: 'b.md' });
	notes.set(note, '[One](eagle://item/ONE)\n[Two](eagle://item/TWO)');
	notes.set(other, '[Two](eagle://item/TWO)\n[Two again](eagle://item/TWO)\n`eagle://item/ONE`');
	plugin.app.vault.cachedRead = async file => notes.get(file);
	const dialogs = [];
	// Intercept the mock Modal.open via the fixture rather than constructing UI in Node.
	plugin.app.onDialog = dialog => dialogs.push(dialog);
	commands.get('asset-backlinks').editorCallback({ getValue: () => notes.get(note), getCursor: () => ({ line: 1 }), getLine: () => '[Two](eagle://item/TWO)' }, { file: note });
	await commands.get('asset-health').callback();
	for (const dialog of dialogs) {
		dialog.progress = { setText: () => {} };
		dialog.render = () => {};
		await dialog.scan();
	}
	assert.equal(dialogs.length, 2);
	assert.equal(dialogs[0].selected.ids[0], 'TWO');
	assert.equal(dialogs[0].rows.length, 1);
	assert.equal(dialogs[0].rows[0].note.path, 'b.md');
	assert.equal(dialogs[1].rows.length, 3);
	assert.equal(dialogs[1].rows.every(row => row.status === 'unverified'), true);
});
