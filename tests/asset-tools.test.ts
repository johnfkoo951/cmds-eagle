import assert from 'node:assert/strict';
import test from 'node:test';
import { captureFolder, portableItemId, sourceForAssetScan, classifyFile } from '../src/asset-tools.ts';

const rules = [
	{ vaultFolder: '강의', library: '/A.library', folderId: 'GENERAL' },
	{ vaultFolder: '강의/기획', library: '/A.library', folderId: 'SPECIFIC' },
	{ vaultFolder: '강의', library: '/B.library', folderId: 'B' },
];

test('capture uses the longest matching folder within a library, independent of order', () => {
	assert.equal(captureFolder('강의/기획/초안/n.md'.normalize('NFD'), '/A.library/', rules), 'SPECIFIC');
	assert.equal(captureFolder('강의/기획/n.md', '/B.library', rules), 'B');
	assert.equal(captureFolder('강의/n.md', '/C.library', rules), undefined);
	assert.equal(captureFolder('강의안/n.md', '/A.library', rules), undefined);
	assert.equal(captureFolder('강의.md', '/A.library', rules), undefined);
});

test('portable detection is limited to the reserved subfolder and safe item IDs', () => {
	assert.equal(portableItemId('/vault/assets/eagle/portable/K1.png', '/vault/assets/eagle'), 'K1');
	assert.equal(portableItemId('/vault/assets/eagle/K1.png', '/vault/assets/eagle'), null);
	assert.equal(portableItemId('/tmp/portable/K1.png', '/vault/assets/eagle'), null);
	assert.equal(portableItemId('/vault/assets/eagle/portable/../K1.png', '/vault/assets/eagle'), null);
});

test('examples and comments do not count as backlinks', () => {
	const example = 'eagle://item/EXAMPLE';
	const actual = '[image](eagle://item/ACTUAL)';
	const cleaned = sourceForAssetScan(['```md', example, '```', '`'+example+'`', '<!-- '+example+' -->', '~~~txt', example, '~~~', actual].join('\n'));
	assert.ok(!cleaned.includes(example));
	assert.ok(cleaned.includes(actual));
});

test('offline volumes are not confused with proven missing originals', () => {
	assert.equal(classifyFile({ exists: false, libraryOnline: false, replacement: false }), 'unverified');
	assert.equal(classifyFile({ exists: false, libraryOnline: true, replacement: false }), 'missing');
	assert.equal(classifyFile({ exists: false, libraryOnline: true, replacement: true }), 'renamed');
	assert.equal(classifyFile({ exists: true, libraryOnline: true, replacement: false }), 'available');
});
