// A repository with units, merged pull requests and a GitHub API, for the
// unit-record tests. The history is real git, and the API stand-in answers from
// that history, in GitHub's shapes, so a test says who committed what and
// nothing else.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { main } from '../actions/unit-record/unit-record.ts';
import { scratchDir } from './harness.ts';

/** Paths and what they hold; null deletes one. */
export type Files = Record<string, string | null>;
type Person = { name: string; address: string };
type Move = [from: string, to: string];

/** A commit of a pull request still to be made. */
export interface NewCommit {
  message: string;
  files?: Files;
  author?: Person;
  move?: Move;
}

interface Pull {
  number: number;
  base: string;
  tip: string;
  merged: boolean;
  /** The commits its merge put on main. */
  brought: string[];
}

type Answer = readonly [status: number, body: unknown];
export type World = Awaited<ReturnType<typeof world>>;

// The action's own git calls inherit this process's environment. A test
// started from a git hook would hand them the hook's repository.
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

export const git = (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trimEnd();

export const PERSON = { name: 'Jana', address: 'jana@example.com' };
/** A commit message as a session signs it. */
export const signed = (subject: string, { model, tool, session, coAuthor }: { model?: string; tool?: string; session?: string; coAuthor?: string } = {}) =>
  [
    subject,
    '',
    ...(model ? [`AI-Model: ${model}`] : []),
    ...(tool ? [`AI-Tool: ${tool}`] : []),
    ...(session ? [`AI-Session: ${session}`] : []),
    ...(coAuthor ? [`Co-Authored-By: ${coAuthor}`] : []),
  ].join('\n');

export const spec = (id: string, risk = 'standard') => `---\nid: ${id}\nrisk: ${risk}\nowner: web\n---\n\n## Requirements\n\n- CART-1  It adds up.\n`;
export const blank = (id: string) =>
  `${JSON.stringify({ id, spec: null, built: { model: null, tool: null, date: null, generator: 'maker@1.0.0', edited_by_hand: null }, acceptance_tests_by: null, strength: null, parts: { tests: null } }, null, 2)}\n`;
export const TEST = "it('CART-1 adds up', () => {});\n";
/** A new unit's files, all of them. */
export const unit = (dir: string, id: string, risk?: string): Files => ({
  [`${dir}/SPEC.md`]: spec(id, risk),
  [`${dir}/unit.json`]: blank(id),
  [`${dir}/src/index.ts`]: 'export const total = 1;\n',
  [`${dir}/acceptance/cart.test.ts`]: TEST,
});
export const without = (files: Files, ...parts: string[]): Files => Object.fromEntries(Object.entries(files).filter(([file]) => !parts.some((part) => file.includes(part))));

export async function world(files: Files = {}) {
  const top = scratchDir('unit-world-');
  const origin = path.join(top, 'origin.git');
  const root = path.join(top, 'clone');
  git(top, ['init', '-q', '--bare', '-b', 'main', origin]);
  git(top, ['clone', '-q', origin, root]);
  git(root, ['checkout', '-q', '-b', 'main']);

  const pulls = new Map<number, Pull>();
  let clock = Date.UTC(2026, 11, 1, 12) / 1000;
  const write = (changes: Files) => {
    for (const [file, text] of Object.entries(changes)) {
      const target = path.join(root, file);
      if (text === null) rmSync(target, { recursive: true });
      else {
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, text);
      }
    }
  };
  /** The next commit's environment: each one is an hour later. */
  const stamp = (author = PERSON) => {
    clock += 3600;
    const date = `${clock} +0000`;
    return { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.address, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'noreply@github.com', GIT_COMMITTER_DATE: date };
  };
  const head = () => git(root, ['rev-parse', 'HEAD']);
  const commit = (message: string, changes: Files = {}, { author, move }: Pick<NewCommit, 'author' | 'move'> = {}) => {
    if (move) {
      mkdirSync(path.join(root, path.dirname(move[1])), { recursive: true });
      git(root, ['mv', ...move]);
    }
    write(changes);
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '--allow-empty', '-m', message], stamp(author));
    return head();
  };
  const push = () => git(root, ['push', '-q', 'origin', 'HEAD:main']);
  /** Adds changes to the last commit, as somebody does who resolves a conflict in a merge. */
  const amend = (changes: Files) => {
    write(changes);
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '--amend', '--no-edit'], stamp());
    return head();
  };

  /** Opens a pull request from `commits` ({ message, files, author, move }), and merges it as asked. */
  const pull = ({ number, commits, merge = 'squash', message }: { number: number; commits: NewCommit[]; merge?: 'squash' | 'rebase' | 'merge' | 'open'; message?: string }) => {
    const base = head();
    git(root, ['checkout', '-q', '-b', `pr-${number}`]);
    for (const { message: text, files: changes, ...rest } of commits) commit(text, changes, rest);
    const tip = head();
    const own = git(root, ['rev-list', '--reverse', `${base}..${tip}`]).split('\n');
    const entry: Pull = { number, base, tip, merged: merge !== 'open', brought: [] };
    pulls.set(number, entry);
    git(root, ['checkout', '-q', ...(merge === 'open' ? ['--detach', base] : ['main'])]);
    if (merge === 'squash') {
      git(root, ['merge', '-q', '--squash', tip]);
      entry.brought = [commit(message ?? `Change (#${number})`)];
    } else if (merge === 'rebase') {
      for (const sha of own) {
        git(root, ['cherry-pick', '--allow-empty', sha], stamp());
        entry.brought.push(head());
      }
    } else {
      git(root, ['merge', '-q', '--no-ff', '-m', message ?? `Merge pull request #${number} from example/pr-${number}`, tip], stamp());
      entry.brought = merge === 'open' ? [] : [head()];
    }
    if (entry.merged) push();
    return head();
  };

  // The API, from the same history.
  const requests: { pathname: string; query: URLSearchParams; headers: IncomingHttpHeaders }[] = [];
  /** A test sets `answer` to answer in GitHub's place; undefined leaves it to the history. */
  const api: { requests: typeof requests; answer: (pathname: string, query: URLSearchParams, count: number) => Answer | undefined } = { requests, answer: () => undefined };
  const changedFiles = (range: string[]) => {
    const names = git(root, ['diff', '--find-renames', '--name-status', '-z', ...range]).split('\0');
    const list: Record<string, unknown>[] = [];
    for (let i = 0; i < names.length - 1; ) {
      const renamed = names[i].startsWith('R');
      const file = names[i + (renamed ? 2 : 1)];
      const patch = git(root, ['diff', '--find-renames', ...range, '--', ...(renamed ? [names[i + 1]] : []), file]).split('\n');
      const lines = patch.slice(patch.findIndex((line) => line.startsWith('@@')));
      const changes = patch.some((line) => line.startsWith('@@')) ? lines.filter((line) => /^[-+]/.test(line)).length : 0;
      list.push({
        filename: file,
        status: ({ A: 'added', D: 'removed', M: 'modified', R: 'renamed', T: 'changed' } as Record<string, string>)[names[i][0]],
        changes,
        ...(renamed ? { previous_filename: names[i + 1] } : {}),
        ...(changes > 0 ? { patch: lines.join('\n') } : {}),
      });
      i += renamed ? 3 : 2;
    }
    return list;
  };
  const page = (list: unknown[], query: URLSearchParams) => {
    const [number, size] = [Number(query.get('page')), Number(query.get('per_page'))];
    return list.slice((number - 1) * size, number * size);
  };
  const describePull = (entry: Pull) => ({ number: entry.number, merged_at: entry.merged ? '2026-12-01T12:00:00Z' : null, merge_commit_sha: entry.brought.at(-1) ?? null });
  const answer = (pathname: string, query: URLSearchParams): Answer => {
    let match: RegExpExecArray | null;
    if ((match = /^\/commits\/(\w+)\/pulls$/.exec(pathname))) {
      return [200, [...pulls.values()].filter((entry) => entry.brought.includes(match![1])).map(describePull)];
    }
    if ((match = /^\/commits\/(\w+)$/.exec(pathname))) return [200, { sha: match[1], files: page(changedFiles([`${match[1]}^`, match[1]]), query) }];
    if ((match = /^\/pulls\/(\d+)(\/commits|\/files)?$/.exec(pathname))) {
      const entry = pulls.get(Number(match[1]));
      if (!entry) return [404, { message: 'Not Found' }];
      if (!match[2]) return [200, describePull(entry)];
      if (match[2] === '/files') return [200, page(changedFiles([entry.base, entry.tip]), query)];
      const list = git(root, ['log', '--reverse', '--format=%H%x00%P%x00%an%x00%ae%x00%B%x01', `${entry.base}..${entry.tip}`]).split('\x01').filter((text) => text.trim() !== '');
      return [
        200,
        page(
          list.map((text) => {
            const [sha, parents, name, email, message] = text.trimStart().split('\0');
            return { sha, parents: parents.split(' ').map((parent) => ({ sha: parent })), commit: { message: message.trimEnd(), author: { name, email } } };
          }),
          query,
        ),
      ];
    }
    if ((match = /^\/contents\/(.+)$/.exec(pathname))) {
      try {
        return [200, git(origin, ['show', `${query.get('ref')}:${decodeURIComponent(match[1])}`])];
      } catch {
        return [404, { message: 'Not Found' }];
      }
    }
    return [404, { message: 'Not Found' }];
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const pathname = url.pathname.replace('/repos/example/app', '');
    requests.push({ pathname, query: url.searchParams, headers: req.headers });
    const [status, body] = api.answer(pathname, url.searchParams, requests.length) ?? answer(pathname, url.searchParams);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  /** Runs the action in the clone. */
  const run = async (env: NodeJS.ProcessEnv = {}, options: Parameters<typeof main>[1] = {}) => {
    const lines: string[] = [];
    const output = path.join(top, 'output');
    const summary = path.join(top, 'summary');
    writeFileSync(output, '');
    writeFileSync(summary, '');
    const seen = requests.length;
    const code = await main(
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        GITHUB_REPOSITORY: 'example/app',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: head(),
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        API_TOKEN: 'test-token',
        AI_ADDRESSES: 'noreply@anthropic.com',
        DEFAULT_BRANCH: 'main',
        ...env,
      },
      { cwd: root, log: (line) => lines.push(line), sleep: async () => {}, today: '2026-12-24', ...options },
    );
    return { code, lines, out: lines.join('\n'), output: readFileSync(output, 'utf8'), summary: readFileSync(summary, 'utf8'), requests: requests.slice(seen).map((r) => r.pathname) };
  };

  if (Object.keys(files).length > 0) commit('Start', files);
  else commit('Start');
  push();
  return {
    top,
    pulls,
    origin,
    root,
    api,
    write,
    commit,
    amend,
    push,
    pull,
    head,
    run,
    record: (env?: NodeJS.ProcessEnv) => run({ MODE: 'record', ...env }),
    check: (number: number, env?: NodeJS.ProcessEnv) => run({ MODE: 'check', PULL_REQUEST: String(number), ...env }),
    json: (file: string) => JSON.parse(readFileSync(path.join(root, file), 'utf8')),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
