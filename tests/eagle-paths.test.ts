import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
	currentFileNameFor,
	isBrowserRenderableImage,
	isEagleLibraryPath,
	parseEagleInfoPath,
	planDrop,
	stemOf,
} from '../src/eagle-paths.ts';

const LIBRARY = '/Users/me/Design.library';
const ORIGINAL = `${LIBRARY}/images/MWHKYE572QCPD.info/Old name.png`;

test('a file inside an Eagle item folder is recognised, on either platform', () => {
	assert.equal(isEagleLibraryPath(ORIGINAL), true);
	assert.equal(isEagleLibraryPath('C:\\Assets\\Design.library\\images\\K1.info\\a.png'), true);
	assert.equal(isEagleLibraryPath('/Users/me/Pictures/a.png'), false);
	assert.equal(isEagleLibraryPath(''), false);
});

test('pasting an existing embed is not mistaken for a library path', () => {
	assert.equal(isEagleLibraryPath(`![a](file://${ORIGINAL})`), false);
});

test('an item path splits into its stable folder, id and current file', () => {
	assert.deepEqual(parseEagleInfoPath(ORIGINAL), {
		dir: `${LIBRARY}/images/MWHKYE572QCPD.info`,
		itemId: 'MWHKYE572QCPD',
		fileName: 'Old name.png',
	});
	assert.deepEqual(parseEagleInfoPath('Z:\\Lib.library\\images\\K1.info\\x.jpg'), {
		dir: 'Z:/Lib.library/images/K1.info',
		itemId: 'K1',
		fileName: 'x.jpg',
	});
});

test('paths that are not one file in an item folder do not parse', () => {
	assert.equal(parseEagleInfoPath(`${LIBRARY}/images/K1.info`), null);
	assert.equal(parseEagleInfoPath('/Users/me/images/K1.info/x.png'), null, 'needs the .library folder');
	assert.equal(parseEagleInfoPath(`${LIBRARY}/images/K1.info/sub/x.png`), null);
});

test('only formats Chromium can draw count as renderable', () => {
	for (const ext of ['png', 'JPG', '.jpeg', 'gif', 'webp', 'svg', 'avif']) {
		assert.equal(isBrowserRenderableImage(ext), true, ext);
	}
	for (const ext of ['pdf', 'mp4', 'mov', 'psd', 'tiff', 'heic', 'ai', '']) {
		assert.equal(isBrowserRenderableImage(ext), false, ext);
	}
});

test('a renamed original resolves to the new original', () => {
	assert.equal(
		currentFileNameFor('Old name.png', { name: 'New name', ext: 'png' }, [
			'metadata.json', 'New name.png', 'New name_thumbnail.png',
		]),
		'New name.png'
	);
});

test('a renamed preview stays a preview, so a PDF embed never points at the PDF', () => {
	assert.equal(
		currentFileNameFor('Old_thumbnail.png', { name: 'New', ext: 'pdf' }, [
			'metadata.json', 'New.pdf', 'New_thumbnail.png',
		]),
		'New_thumbnail.png'
	);
});

test('a name stored decomposed on disk still matches the composed metadata name', () => {
	const composed = '조연당포스터';
	const decomposed = composed.normalize('NFD');
	assert.equal(
		currentFileNameFor('old.pdf', { name: composed, ext: 'pdf' }, [`${decomposed}.pdf`]),
		`${decomposed}.pdf`
	);
});

test('when Eagle sanitised the name on disk, the one file with the right role is used', () => {
	assert.equal(
		currentFileNameFor('a.png', { name: 'a/b', ext: 'png' }, ['metadata.json', 'a_b.png', 'a_b_thumbnail.png']),
		'a_b.png'
	);
});

test('nothing is guessed for a deleted item or an empty folder', () => {
	assert.equal(currentFileNameFor('a.png', { name: 'a', ext: 'png', isDeleted: true }, ['a.png']), null);
	assert.equal(currentFileNameFor('a.png', { name: 'b', ext: 'png' }, ['metadata.json']), null);
	assert.equal(currentFileNameFor('a.png', { name: 'b', ext: 'png' }, ['b.jpg']), null, 'wrong extension');
});

test('the stem drops the extension or the preview suffix', () => {
	assert.equal(stemOf('Old name.png'), 'Old name');
	assert.equal(stemOf('Old name_thumbnail.png'), 'Old name');
	assert.equal(stemOf('archive.tar.gz'), 'archive.tar');
	assert.equal(stemOf('.hidden'), '.hidden');
});

interface FakeFile { path: string; image: boolean }
const fromEagle: FakeFile = { path: ORIGINAL, image: true };
const fromFinder: FakeFile = { path: '/Users/me/Desktop/shot.png', image: true };
const fromBrowser: FakeFile = { path: '', image: true };
const pdfFromFinder: FakeFile = { path: '/Users/me/Desktop/doc.pdf', image: false };
const plan = (files: FakeFile[], capture = true) =>
	planDrop(files, file => file.path, file => capture && file.image);

test('a file dragged out of Eagle is linked, never captured again (#6)', () => {
	assert.deepEqual(plan([fromEagle]), { eaglePaths: [ORIGINAL], capture: [] });
});

test('Eagle items are linked even when capture is off', () => {
	assert.deepEqual(plan([fromEagle], false), { eaglePaths: [ORIGINAL], capture: [] });
});

test('images from elsewhere are still captured', () => {
	assert.deepEqual(plan([fromFinder, fromBrowser]), { eaglePaths: [], capture: [fromFinder, fromBrowser] });
});

test('a mixed drop links the Eagle items and captures the rest', () => {
	assert.deepEqual(plan([fromEagle, fromFinder]), { eaglePaths: [ORIGINAL], capture: [fromFinder] });
});

test('a drop is left to Obsidian when any file would otherwise be lost', () => {
	assert.equal(plan([fromEagle, pdfFromFinder]), null);
	assert.equal(plan([fromFinder], false), null);
	assert.equal(plan([]), null);
});

test('only a standalone file path is captured, not wrapped Markdown or prose', () => {
	assert.ok(isEagleLibraryPath(`file://${ORIGINAL}`));
	assert.equal(isEagleLibraryPath(`[![a](file://${ORIGINAL})](eagle://item/K1)`), false);
	assert.equal(isEagleLibraryPath(`example: ${ORIGINAL}`), false);
	assert.equal(isEagleLibraryPath(`${ORIGINAL}\n${ORIGINAL}`), false);
});
