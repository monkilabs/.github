// Who wrote a commit, by its own account, and which parts of which units it
// wrote.
//
// A TRAILER IS A CLAIM. Whoever writes the commit writes the trailer, and
// nothing here can prove one. What this gives is a record of what was claimed,
// at the time, by the one who knew. It finds slips, not lies.
import { COMMENT_LINE, SKIPPED_TEST, TEST_FILE } from '../spec-check/check.ts';
import { tidy } from '../../lib/text.ts';
import { ownerOf, type Unit } from '../../lib/units.ts';
import type { ChangedFile, ChangedPart, ChangedParts, Commit, Writer } from './types.ts';

const TRAILER = /^([A-Za-z][A-Za-z0-9-]*):\s+(\S.*)$/;

/**
 * A message's trailers: the lines `Key: value` in its last paragraphs. Several
 * paragraphs, because tools add theirs after a blank line of their own; never
 * the first one, the subject, where `fix: …` looks the same.
 */
export function readTrailers(message: string) {
  const paragraphs = message.replace(/\r\n?/g, '\n').trim().split(/\n[ \t]*\n/).slice(1);
  const trailers: { key: string; value: string }[] = [];
  for (const paragraph of paragraphs.reverse()) {
    const lines = paragraph.split('\n').filter((line) => line.trim() !== '');
    // An indented line continues the one above it, as git reads it.
    if (!lines.every((line, i) => TRAILER.test(line) || (i > 0 && /^\s/.test(line)) || line.startsWith('(cherry picked from commit '))) break;
    const found: typeof trailers = [];
    for (const line of lines) {
      const match = TRAILER.exec(line);
      if (match) found.push({ key: match[1].toLowerCase(), value: match[2].trim() });
      else if (/^\s/.test(line) && found.length > 0) found.at(-1)!.value += ` ${line.trim()}`;
    }
    trailers.unshift(...found);
  }
  return trailers;
}

/** The commit's models, tools and sessions, as it names them. No model: nothing in it says a model wrote it. */
export function writerOf({ message, author }: Pick<Commit, 'message' | 'author'>, aiAddresses: string[]): Writer {
  const trailers = readTrailers(message);
  const values = (key: string) => trailers.filter((t) => t.key === key).map((t) => tidy(t.value, 100)).filter(Boolean);
  let models = values('ai-model');
  // Then a co-author by address, and then the author: a hosted agent commits
  // under its own address and may leave no trailer at all.
  const matching = (people: Commit['author'][]) => people.filter(({ address }) => aiAddresses.includes(address.trim().toLowerCase())).map(({ name, address }) => tidy(name || address, 100));
  if (models.length === 0) {
    const coAuthors = trailers.filter((t) => t.key === 'co-authored-by').map((t) => /^(.*?)\s*<([^<>]*)>$/.exec(t.value)).filter((match) => match !== null);
    models = matching(coAuthors.map(([, name, address]) => ({ name, address })));
  }
  if (models.length === 0) models = matching([author]);
  return { models, tools: values('ai-tool'), sessions: values('ai-session') };
}

/** Names in their first order, without repeats: `claude-opus-5-6` and `Claude Opus 5.6` are one. */
export function joinNames(names: string[]): string {
  const seen = new Map<string, string>();
  for (const name of names) {
    const key = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    if (!seen.has(key)) seen.set(key, name);
  }
  return [...seen.values()].join(', ');
}

/**
 * An acceptance test file as a generator leaves it: added, and with no
 * requirement named on a live line, which is how spec-check tells a test from
 * a note about one. Whoever commits the unit's empty shell has not written its
 * tests.
 */
function isEmptyShell({ file, added, patch }: ChangedFile): boolean {
  if (!added || patch === null || !TEST_FILE.test(file.slice(file.lastIndexOf('/') + 1))) return false;
  return !patch
    .split('\n')
    .filter((line) => line.startsWith('+'))
    .map((line) => line.slice(1))
    .some((line) => /(?<![\w-])[A-Z][A-Z0-9]*-A?\d+(?![\w-])/.test(line) && !COMMENT_LINE.test(line) && !SKIPPED_TEST.test(line));
}

/** Notes where a unit's folder was before `files` moved it, so older commits still find it. */
export function followMoves(files: ChangedFile[], units: Unit[]) {
  for (const { file, from } of files) {
    const owner = from === null ? null : ownerOf(file, units);
    if (from === null || !owner || !['spec', 'contract', 'record', 'kept'].includes(owner.part)) continue;
    const old = from === owner.rest ? '' : from.endsWith(`/${owner.rest}`) ? from.slice(0, -owner.rest.length - 1) : null;
    if (old !== null && !owner.unit.dirs.includes(old)) owner.unit.dirs.push(old);
  }
}

/**
 * What a list of changed files did to each unit: a map from the unit to its
 * changed parts, each with its files. A file that only moved along with its
 * unit was not written again. `shell` holds the empty test files.
 */
export function partsChanged(files: ChangedFile[], units: Unit[]): ChangedParts {
  const changed: ChangedParts = new Map();
  const add = (unit: Unit, part: ChangedPart, entry: ChangedFile) => {
    if (!changed.has(unit)) changed.set(unit, new Map());
    const parts = changed.get(unit)!;
    parts.set(part, [...(parts.get(part) ?? []), entry]);
  };
  for (const entry of files) {
    const now = ownerOf(entry.file, units);
    const was = entry.from === null ? null : ownerOf(entry.from, units);
    if (was && was.unit !== now?.unit) add(was.unit, was.part, entry);
    if (!now || (entry.moved && was?.unit === now.unit && was.rest === now.rest)) continue;
    add(now.unit, now.part === 'tests' && isEmptyShell(entry) ? 'shell' : now.part, entry);
  }
  return changed;
}
