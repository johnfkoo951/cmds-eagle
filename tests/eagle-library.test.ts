import test from 'node:test';
import assert from 'node:assert/strict';

import {
	libraryNameFromPath,
	normalizeLibraryPath,
	flattenFolders,
	findFolderByPath,
	findFolderById,
	resolveDefaultFolder,
	libraryProfileFor,
	upsertLibraryProfile,
	removeLibraryProfile,
	classifyLibraryPresence,
	missingLibraryPaths,
	parseEagleReferences,
	groupReferencesByLibrary,
} from '../src/eagle-library.ts';
import type { EagleFolder, EagleLibraryProfile } from '../src/types.ts';

function folder(id: string, name: string, children: EagleFolder[] = [], imageCount = 0): EagleFolder {
	return {
		id,
		name,
		description: '',
		children,
		modificationTime: 0,
		tags: [],
		imageCount,
		descendantImageCount: imageCount,
	};
}

// Shaped after the real tree returned by a live Eagle 4.0.0.
const TREE: EagleFolder[] = [
	folder('ML4XUV682EBDI', 'CMDS Sample User', [
		folder('MMMTST64WF8BD', 'Publish', [], 12),
		folder('ML4Y3NZQWXK7J', 'Mobile Operations Center', [], 3),
	]),
	folder('MCWXNRUG44A35', 'Projects(in progress)', [
		folder('MD4H5PUEUTPCN', 'Jazz Blend', [], 27),
	]),
];

test('libraryNameFromPath strips the .library suffix', () => {
	assert.equal(
		libraryNameFromPath('/Users/example/CMDS Sync/70. CMDS Shared Library/CMDS Design Library.library'),
		'CMDS Design Library'
	);
});

test('libraryNameFromPath tolerates trailing slashes, Windows paths and missing suffix', () => {
	assert.equal(libraryNameFromPath('/Users/x/Photo.library/'), 'Photo');
	assert.equal(libraryNameFromPath('Z:\\Assets\\Shared.library'), 'Shared');
	assert.equal(libraryNameFromPath('\\\\NAS\\share\\Team.library\\'), 'Team');
	assert.equal(libraryNameFromPath('/Users/x/NotALibrary'), 'NotALibrary');
	assert.equal(libraryNameFromPath(''), '');
});

test('flattenFolders produces display paths depth-first in sibling order', () => {
	assert.deepEqual(
		flattenFolders(TREE).map(f => `${f.depth}:${f.path}`),
		[
			'0:CMDS Sample User',
			'1:CMDS Sample User/Publish',
			'1:CMDS Sample User/Mobile Operations Center',
			'0:Projects(in progress)',
			'1:Projects(in progress)/Jazz Blend',
		]
	);
});

test('flattenFolders carries id and image count, defaulting a missing count to 0', () => {
	const flat = flattenFolders(TREE);
	const jazz = flat.find(f => f.name === 'Jazz Blend');
	assert.equal(jazz?.id, 'MD4H5PUEUTPCN');
	assert.equal(jazz?.imageCount, 27);

	const countless = { ...folder('X1', 'Countless') } as Partial<EagleFolder>;
	delete countless.imageCount;
	assert.equal(flattenFolders([countless as EagleFolder])[0].imageCount, 0);
});

test('flattenFolders survives a self-referential tree instead of hanging', () => {
	const loop = folder('LOOP', 'Loop');
	loop.children = [loop];
	const flat = flattenFolders([loop]);
	assert.deepEqual(flat.map(f => f.path), ['Loop']);
});

test('flattenFolders skips a folder repeated elsewhere in the tree', () => {
	const shared = folder('DUP', 'Shared');
	const flat = flattenFolders([folder('A', 'A', [shared]), folder('B', 'B', [shared])]);
	assert.deepEqual(flat.map(f => f.path), ['A', 'A/Shared', 'B']);
});

test('flattenFolders handles an empty or absent tree', () => {
	assert.deepEqual(flattenFolders([]), []);
	assert.deepEqual(flattenFolders(undefined as unknown as EagleFolder[]), []);
});

test('folder lookup by path is exact and case-sensitive', () => {
	const flat = flattenFolders(TREE);
	assert.equal(findFolderByPath(flat, 'CMDS Sample User/Publish')?.id, 'MMMTST64WF8BD');
	assert.equal(findFolderByPath(flat, 'cmds yohan koo/publish'), null);
	assert.equal(findFolderByPath(flat, 'Publish'), null, 'a leaf name must not match a nested path');
	assert.equal(findFolderByPath(flat, ''), null);
});

test('folder lookup by id', () => {
	const flat = flattenFolders(TREE);
	assert.equal(findFolderById(flat, 'MD4H5PUEUTPCN')?.path, 'Projects(in progress)/Jazz Blend');
	assert.equal(findFolderById(flat, 'GONE'), null);
	assert.equal(findFolderById(flat, ''), null);
});

const PROFILE: EagleLibraryProfile = {
	path: '/Users/x/Design.library',
	name: 'Design',
	defaultFolderId: 'MMMTST64WF8BD',
	defaultFolderPath: 'CMDS Sample User/Publish',
};

test('resolveDefaultFolder prefers the stored id', () => {
	assert.deepEqual(resolveDefaultFolder(flattenFolders(TREE), PROFILE), {
		id: 'MMMTST64WF8BD',
		path: 'CMDS Sample User/Publish',
		repaired: false,
	});
});

test('resolveDefaultFolder recovers a re-created folder by path and flags the repair', () => {
	const recreated: EagleFolder[] = [
		folder('CMDS', 'CMDS Sample User', [folder('NEWID12345678', 'Publish', [], 4)]),
	];
	assert.deepEqual(resolveDefaultFolder(flattenFolders(recreated), PROFILE), {
		id: 'NEWID12345678',
		path: 'CMDS Sample User/Publish',
		repaired: true,
	});
});

test('resolveDefaultFolder returns null when neither id nor path survives', () => {
	assert.equal(resolveDefaultFolder(flattenFolders([folder('Z', 'Zebra')]), PROFILE), null);
});

test('resolveDefaultFolder returns null for a profile with no default set', () => {
	const blank: EagleLibraryProfile = { ...PROFILE, defaultFolderId: '', defaultFolderPath: '' };
	assert.equal(resolveDefaultFolder(flattenFolders(TREE), blank), null);
});

test('libraryProfileFor matches on path', () => {
	assert.equal(libraryProfileFor([PROFILE], '/Users/x/Design.library')?.name, 'Design');
	assert.equal(libraryProfileFor([PROFILE], '/Users/x/Other.library'), null);
	assert.equal(libraryProfileFor([PROFILE], ''), null);
	assert.equal(libraryProfileFor([], '/Users/x/Design.library'), null);
});

test('upsertLibraryProfile appends a new library without mutating the input', () => {
	const input = [PROFILE];
	const added: EagleLibraryProfile = {
		path: '/Users/x/Photo.library',
		name: 'Photo',
		defaultFolderId: '',
		defaultFolderPath: '',
	};

	const next = upsertLibraryProfile(input, added);
	assert.equal(next.length, 2);
	assert.equal(input.length, 1, 'settings arrays must not be mutated in place');
	assert.notEqual(next, input);
});

test('upsertLibraryProfile updates in place, preserving position', () => {
	const first: EagleLibraryProfile = { ...PROFILE, path: '/a.library', name: 'A' };
	const second: EagleLibraryProfile = { ...PROFILE, path: '/b.library', name: 'B' };

	const next = upsertLibraryProfile([first, second], {
		...second,
		defaultFolderId: 'CHANGED',
		defaultFolderPath: 'Inbox',
	});

	assert.equal(next.length, 2);
	assert.equal(next[0].path, '/a.library');
	assert.equal(next[1].defaultFolderId, 'CHANGED');
	assert.equal(next[1].defaultFolderPath, 'Inbox');
	assert.equal(second.defaultFolderId, PROFILE.defaultFolderId, 'the original entry must be untouched');
});

test('normalizeLibraryPath folds the trailing-separator forms Eagle reports', () => {
	// Eagle's own /api/library/history returns both spellings for one library.
	assert.equal(
		normalizeLibraryPath('/Users/example/Photos/Sample User Library.library/'),
		normalizeLibraryPath('/Users/example/Photos/Sample User Library.library')
	);
	assert.equal(normalizeLibraryPath('Z:\\Assets\\Shared.library\\'), 'Z:\\Assets\\Shared.library');
	assert.equal(normalizeLibraryPath(''), '');
});

test('a library is never split in two by a trailing slash', () => {
	const slashed: EagleLibraryProfile = {
		path: '/Users/x/Photo.library/',
		name: 'Photo',
		defaultFolderId: 'F1',
		defaultFolderPath: 'Inbox',
	};

	const merged = upsertLibraryProfile([slashed], { ...slashed, path: '/Users/x/Photo.library' });
	assert.equal(merged.length, 1, 'the two spellings must collapse into one profile');
	assert.equal(merged[0].path, '/Users/x/Photo.library', 'the stored path is normalised');

	assert.equal(libraryProfileFor(merged, '/Users/x/Photo.library/')?.defaultFolderId, 'F1');
	assert.equal(libraryProfileFor([slashed], '/Users/x/Photo.library')?.name, 'Photo');
});

// A real note produced by linkMode 'cmds-eagle', with items from TWO libraries.
const NOTE = `# Test

![CleanShot A](file:///Users/example/CMDS%20Sync/70.%20CMDS%20Shared%20Library/CMDS%20Design%20Library.library/images/EXAMPLEITEM01.info/CleanShot%202026-09-10%20at%2009.12.15%402x.png)
> \`png\` · 119.0 KB · 912×684 · [Open in Eagle](eagle://item/EXAMPLEITEM01)

![CleanShot B](file:///Users/example/Photos/Sample%20User%20Photo.library/images/EXAMPLEITEM02.info/CleanShot%202026-09-10%20at%2009.17.19%402x.png)
> \`png\` · 171.3 KB · 534×414 · [Open in Eagle](eagle://item/EXAMPLEITEM02)

[link only](eagle://item/ZZZLINKONLY01)
`;

test('parseEagleReferences finds every item once, decoding percent-escapes', () => {
	const refs = parseEagleReferences(NOTE);
	assert.deepEqual(refs.map(r => r.id).sort(), ['EXAMPLEITEM01', 'EXAMPLEITEM02', 'ZZZLINKONLY01']);

	const a = refs.find(r => r.id === 'EXAMPLEITEM01');
	assert.equal(a?.libraryPath, '/Users/example/CMDS Sync/70. CMDS Shared Library/CMDS Design Library.library');
	assert.equal(
		a?.filePath,
		'/Users/example/CMDS Sync/70. CMDS Shared Library/CMDS Design Library.library/images/EXAMPLEITEM01.info/CleanShot 2026-09-10 at 09.12.15@2x.png'
	);
});

test('an item embedded and deep-linked is not counted twice', () => {
	assert.equal(parseEagleReferences(NOTE).filter(r => r.id === 'EXAMPLEITEM01').length, 1);
});

test('a deep-link-only item carries no library or file path', () => {
	const ref = parseEagleReferences(NOTE).find(r => r.id === 'ZZZLINKONLY01');
	assert.equal(ref?.libraryPath, undefined);
	assert.equal(ref?.filePath, undefined);
});

test('references group by library, with unknown ones under an empty key', () => {
	const grouped = groupReferencesByLibrary(parseEagleReferences(NOTE));
	assert.equal(grouped.size, 3);
	assert.equal(grouped.get('/Users/example/Photos/Sample User Photo.library')?.length, 1);
	assert.equal(grouped.get('')?.length, 1, 'the deep-link-only item has no known library');
});

test('parseEagleReferences returns nothing for a note with no Eagle content', () => {
	assert.deepEqual(parseEagleReferences('# Plain\n\n![local](attachments/x.png)\n'), []);
});

// --- missing-library detection -------------------------------------------------

function profile(path: string, defaultFolderId = ''): EagleLibraryProfile {
	return { path, name: libraryNameFromPath(path), defaultFolderId, defaultFolderPath: '' };
}

const RENAMED = '/Users/y/Photos/Sample User Library.library';
const LIVE = '/Users/y/Photos/Personal Library.library';
const OFFLINE = '/Volumes/Archive/Shots.library';

test('removeLibraryProfile drops the match and leaves the rest untouched', () => {
	const before = [profile(RENAMED), profile(LIVE)];
	const after = removeLibraryProfile(before, RENAMED);
	assert.deepEqual(after.map(p => p.path), [LIVE]);
	assert.equal(before.length, 2, 'input array must not be mutated');
});

test('removeLibraryProfile ignores a trailing separator and an unknown path', () => {
	assert.deepEqual(removeLibraryProfile([profile(LIVE)], `${LIVE}/`).length, 0);
	assert.deepEqual(removeLibraryProfile([profile(LIVE)], RENAMED).length, 1);
});

test('a library is missing only when Eagle forgot it AND it is off disk', () => {
	assert.equal(classifyLibraryPresence({ inEagleHistory: false, existsOnDisk: false }), 'missing');
	assert.equal(classifyLibraryPresence({ inEagleHistory: true, existsOnDisk: true }), 'present');
});

test('an unmounted volume Eagle still remembers is present, not missing', () => {
	assert.equal(classifyLibraryPresence({ inEagleHistory: true, existsOnDisk: false }), 'present');
});

test('a library on disk that Eagle has not opened yet is present', () => {
	assert.equal(classifyLibraryPresence({ inEagleHistory: false, existsOnDisk: true }), 'present');
});

test('nothing is judged when Eagle could not be asked', () => {
	assert.equal(classifyLibraryPresence({ inEagleHistory: null, existsOnDisk: false }), 'unverified');
	assert.deepEqual(missingLibraryPaths([profile(RENAMED)], null, () => false), []);
});

test('missingLibraryPaths reports only the renamed library', () => {
	const libraries = [profile(RENAMED), profile(LIVE), profile(OFFLINE)];
	const onDisk = new Set([LIVE]);
	const missing = missingLibraryPaths(
		libraries,
		[LIVE, OFFLINE],           // Eagle still remembers the unmounted volume
		path => onDisk.has(path)
	);
	assert.deepEqual(missing, [RENAMED]);
});

test('missingLibraryPaths matches history entries that carry a trailing separator', () => {
	const missing = missingLibraryPaths([profile(LIVE)], [`${LIVE}/`], () => false);
	assert.deepEqual(missing, []);
});
