/** Offsets are UTF-16 offsets into the original Markdown, not rendered text. */
export interface NoteEdit {
	at: number;
	before: string;
	after: string;
}

/** Fail closed on a stale position. Never search forward for another occurrence. */
export function applyExactEdits(content: string, edits: NoteEdit[]): string | null {
	const chunks: string[] = [];
	let cursor = 0;
	for (const { at, before, after } of [...edits].sort((a, b) => a.at - b.at)) {
		if (!Number.isInteger(at) || at < cursor || !before || !content.startsWith(before, at)) return null;
		chunks.push(content.slice(cursor, at), after);
		cursor = at + before.length;
	}
	chunks.push(content.slice(cursor));
	return chunks.join('');
}

/** During network I/O the user may edit other paragraphs. Only rebase a whole
 * unchanged line that occurs exactly once in both versions. Ambiguity cancels
 * the note's batch, leaving all the uploaded URLs available for manual use. */
export function applyUploadedEdits(snapshot: string, latest: string, edits: NoteEdit[]): string | null {
	if (latest === snapshot) return applyExactEdits(latest, edits);
	const lines = (text: string) => {
		const offsets = new Map<string, number>();
		let offset = 0;
		for (const line of text.split('\n')) {
			offsets.set(line, offsets.has(line) ? -1 : offset);
			offset += line.length + 1;
		}
		return offsets;
	};
	const oldLines = lines(snapshot);
	const newLines = lines(latest);
	const mapped: NoteEdit[] = [];
	for (const edit of edits) {
		const start = snapshot.lastIndexOf('\n', edit.at - 1) + 1;
		const end = snapshot.indexOf('\n', edit.at);
		const line = snapshot.slice(start, end < 0 ? undefined : end);
		const newOffset = newLines.get(line) ?? -1;
		if (oldLines.get(line) !== start || newOffset < 0 || edit.before.includes('\n')) return null;
		mapped.push({ ...edit, at: newOffset + edit.at - start });
	}
	return applyExactEdits(latest, mapped);
}
