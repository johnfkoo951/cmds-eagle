import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyExactEdits, applyUploadedEdits } from '../src/note-edits.ts';

const link = '![가](asset.png)';
const edit = { at: 0, before: link, after: '![가](https://example.org/$&)' };
test('stale metadata and overlapping edits leave the whole note unchanged', () => {
	assert.equal(applyExactEdits(`text\n${link}`, [edit]), null);
	assert.equal(applyExactEdits(link, [edit, edit]), null);
});
test('batch edits use original offsets even on the same line; URL tokens are literal', () => {
	const right = { ...edit, at: link.length + 1 };
	assert.equal(applyExactEdits(`${link} ${link}`, [right, edit]), `${edit.after} ${edit.after}`);
});
test('a concurrent edit above or below the link survives', () => {
	assert.equal(applyUploadedEdits(link, `🌄\n${link}\nnew`, [edit]), `🌄\n${edit.after}\nnew`);
});
test('do not resurrect a removed link or guess between duplicates', () => {
	for (const latest of ['', '![가](new.png)', `${link}\n${link}`]) {
		assert.equal(applyUploadedEdits(link, latest, [edit]), null);
	}
	assert.equal(applyUploadedEdits(`${link}\n${link}`, link, [edit]), null);
});
