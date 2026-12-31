// What the checkout's own git says: the default branch's history, one merge at
// a time, and the commits a merge without a pull request brought. git runs
// without a shell, and every list is NUL-separated, so a file name is only
// ever a name.
import { execFileSync } from 'node:child_process';
import { InputError } from './config.ts';
import { ownerOf, type Part, type Unit } from '../../lib/units.ts';
import type { ChangedFile, CommitWithFiles, MainlineCommit } from './types.ts';

const CHUNK = 500;

export function git(args: string[], cwd: string, { input }: { input?: string } = {}): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', input, maxBuffer: 2 ** 30, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  } catch (error) {
    throw new InputError(`git ${args[0]} failed: ${String((error as { stderr?: string }).stderr || (error as Error).message).trim()}`);
  }
}

/** Fails unless `cwd` is the top of a checkout; with `full`, of one that has its history. */
export function checkCheckout(cwd: string, { full }: { full: boolean }) {
  if (git(['rev-parse', '--show-prefix'], cwd).trim() !== '') throw new InputError("Run this from the repository's root: paths in git and on GitHub start there.");
  if (full && git(['rev-parse', '--is-shallow-repository'], cwd).trim() === 'true') {
    throw new InputError('This checkout has no history, so every file would look as if the last commit had written it. Check out with fetch-depth: 0.');
  }
}

/** The files git tracks in each unit: a map from the unit to its parts, each with its files. */
export function partsPresent(cwd: string, units: Unit[]) {
  const present = new Map(units.map((unit) => [unit, new Map<Part, string[]>()]));
  for (const file of git(['ls-files', '-z'], cwd).split('\0').filter(Boolean)) {
    const owner = ownerOf(file, units);
    if (!owner) continue;
    const parts = present.get(owner.unit)!;
    parts.set(owner.part, [...(parts.get(owner.part) ?? []), file]);
  }
  return present;
}

/** A file's text in a commit, or null when the commit does not have it. */
export function textAt(cwd: string, commit: string, file: string): string | null {
  if (git(['ls-tree', '-z', '--full-tree', commit, '--', file], cwd) === '') return null;
  return git(['cat-file', 'blob', `${commit}:${file}`], cwd);
}

const log = (args: string[], fields: string[], cwd: string) => {
  // Only an exact rename counts as a move: a file that changed on the way was
  // written by whoever moved it. Settings that change git's output are fixed.
  const text = git(
    ['-c', 'log.showSignature=false', 'log', '-z', '--name-status', '--find-renames=100%', `--format=${fields.join('%x00')}`, ...args, '--'],
    cwd,
  );
  const tokens = text.split('\0');
  const commits: { fields: string[]; files: ChangedFile[] }[] = [];
  let at = 0;
  // Each commit is its fields, then a status and one or two paths per file. A
  // status never looks like the first field, a commit's full hash.
  while (at < tokens.length - 1) {
    const commit: (typeof commits)[number] = { fields: tokens.slice(at, at + fields.length), files: [] };
    at += fields.length;
    for (;;) {
      const status = /^\n?([ACDMRTUX])\d*$/.exec(tokens[at] ?? '')?.[1];
      if (!status) break;
      const renamed = status === 'R' || status === 'C';
      const [first, second] = [tokens[at + 1], tokens[at + 2]];
      at += renamed ? 3 : 2;
      commit.files.push({
        file: renamed ? second : first,
        from: status === 'R' ? first : null,
        moved: status === 'R',
        added: status === 'A' || status === 'C',
        removed: status === 'D',
        patch: null,
      });
    }
    commits.push(commit);
  }
  return commits;
};

const day = (seconds: string) => new Date(Number(seconds) * 1000).toISOString().slice(0, 10);

/**
 * The default branch's own commits from HEAD back, newest first, each with
 * what it changed against the commit before it: for a merge, everything the
 * merge brought. Read in pieces, because a caller usually stops early.
 */
export function* mainline(cwd: string): Generator<MainlineCommit> {
  let from = 'HEAD';
  while (from) {
    const found = log(['--first-parent', '--diff-merges=first-parent', '-n', String(CHUNK), from], ['%H', '%ct', '%P', '%s'], cwd);
    from = '';
    for (const { fields, files } of found) {
      const [sha, seconds, parents, subject] = fields;
      const parent = parents.split(' ')[0];
      yield { sha, day: day(seconds), parent, subject, files };
      from = parent;
    }
  }
}

/** The commits the push that started this run brought, by their hash. */
export function pushedCommits(cwd: string, before: string): Set<string> {
  // Zeros for a new branch, and a commit that is gone after a force push:
  // neither names a range.
  if (!/^[0-9a-f]{40}$/.test(before) || /^0+$/.test(before)) return new Set();
  try {
    git(['merge-base', '--is-ancestor', before, 'HEAD'], cwd);
  } catch {
    return new Set();
  }
  return new Set(git(['rev-list', '--first-parent', `${before}..HEAD`], cwd).split('\n').filter(Boolean));
}

/** The commits that came with one commit of the default branch: what a merge merged, else the commit itself. */
export function broughtBy(cwd: string, { sha, parent }: Pick<MainlineCommit, 'sha' | 'parent'>): CommitWithFiles[] {
  const fields = ['%H', '%an', '%ae', '%B'];
  const merged = parent ? log(['--no-merges', '--reverse', `${parent}..${sha}`], fields, cwd) : [];
  const own = merged.length > 0 ? merged : log(['-1', '--diff-merges=first-parent', sha], fields, cwd);
  return own.map(({ fields: [hash, name, address, message], files }) => ({ sha: hash, message, author: { name, address }, merge: false, files }));
}
