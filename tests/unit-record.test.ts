// unit-record, mode: record. Merged pull requests are made with real git, and
// an API stand-in answers from the same history (unit-world.ts); the test
// then runs the action's main and reads the unit.json files and the pushes.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { joinNames, readTrailers, writerOf } from '../actions/unit-record/authorship.ts';
import { REPO_ROOT, cleanUp, findStep, readAction, readWorkflow, runStep } from './harness.ts';
import { PERSON, TEST, blank, git, signed, spec, unit, without, world, type Files, type World } from './unit-world.ts';

const open: World[] = [];
/** A world that closes itself after the test. */
const start = async (files?: Files) => {
  const w = await world(files);
  open.push(w);
  return w;
};
afterEach(async () => {
  for (const w of open.splice(0)) await w.close();
  cleanUp();
});

const CART = 'src/cart';
const RECORD = `${CART}/unit.json`;
const A = { model: 'vendor-a/model-5', tool: 'agent@3.2', session: 's-1' };
const B = { model: 'vendor-b/model-7', session: 's-2' };
const code = (text: unknown) => ({ [`${CART}/src/index.ts`]: `export const total = ${text};\n` });
const tests = (text: string) => ({ [`${CART}/acceptance/cart.test.ts`]: `${TEST}// ${text}\n` });

/** A repository whose one unit is already recorded. */
async function recorded() {
  const w = await start(unit(CART, 'shop.cart'));
  w.pull({ number: 1, commits: [{ message: signed('feat: code', A), files: code(2) }, { message: signed('test: cart', B), files: tests('one') }] });
  assert.equal((await w.record({ PUSH: 'true' })).code, 0);
  return w;
}

describe('unit-record: a merge', () => {
  for (const merge of ['squash', 'merge', 'rebase'] as const) {
    it(`fills in the record after a ${merge}, from the pull request's own commits`, async () => {
      const w = await start();
      const before = w.head();
      w.pull({
        number: 5,
        merge,
        commits: [
          { message: signed('feat: cart', A), files: without(unit(CART, 'shop.cart'), 'acceptance') },
          { message: signed('test: cart', B), files: tests('one') },
        ],
      });
      const r = await w.record({ BEFORE: before });
      assert.equal(r.code, 0, r.out);
      assert.match(r.output, /^changed=true\npushed=false$/m);
      const record = w.json(RECORD);
      assert.match(record.spec, /^sha256:[0-9a-f]{64}$/);
      assert.deepEqual(record.built, { model: 'vendor-a/model-5', tool: 'agent@3.2', date: '2026-12-01', generator: 'maker@1.0.0', edited_by_hand: null });
      assert.equal(record.acceptance_tests_by, 'vendor-b/model-7');
    });
  }

  it('changes nothing the second time, and asks GitHub nothing once the record is committed', async () => {
    const w = await recorded();
    const written = readFileSync(path.join(w.root, RECORD), 'utf8');
    const r = await w.record({ PUSH: 'true' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Every record is up to date\./);
    assert.match(r.output, /^changed=false\npushed=false$/m);
    assert.deepEqual(r.requests, []);
    assert.equal(readFileSync(path.join(w.root, RECORD), 'utf8'), written);
  });

  it('writes only the part that changed, and leaves the fields it cannot know', async () => {
    const w = await recorded();
    const scored = { ...w.json(RECORD), strength: 83, parts: { tests: 24 } };
    scored.built.edited_by_hand = 0.04;
    w.commit('chore: scores', { [RECORD]: JSON.stringify(scored) });
    w.push();

    w.pull({ number: 2, commits: [{ message: signed('test: more', { model: 'vendor-c/model-1' }), files: tests('two') }] });
    assert.equal((await w.record()).code, 0);
    assert.deepEqual(w.json(RECORD), { ...scored, acceptance_tests_by: 'vendor-c/model-1' });

    w.commit('chore: record');
    w.pull({ number: 3, commits: [{ message: signed('docs: spec', { model: 'vendor-c/model-1' }), files: { [`${CART}/SPEC.md`]: `${spec('shop.cart')}- CART-2  It rounds.\n` } }] });
    const r = await w.record();
    assert.equal(r.code, 0);
    const after = w.json(RECORD);
    assert.notEqual(after.spec, scored.spec);
    assert.deepEqual({ ...after, spec: scored.spec }, { ...scored, acceptance_tests_by: 'vendor-c/model-1' });
    assert.deepEqual(r.requests, [], 'a changed spec needs no answer from GitHub');
  });

  it('leaves a unit alone when only its contract, or another unit inside it, changed', async () => {
    const w = await recorded();
    const inner = `${CART}/src/coupon`;
    w.pull({ number: 2, commits: [{ message: signed('feat: coupon', B), files: { ...unit(inner, 'shop.coupon'), [`${CART}/contract.ts`]: 'export {};\n' } }] });
    const outer = w.json(RECORD);
    assert.equal((await w.record()).code, 0);
    assert.deepEqual(w.json(RECORD), outer);
    assert.equal(w.json(`${inner}/unit.json`).built.model, 'vendor-b/model-7');
  });

  it('gives a unit without a record one, and a unit without code no builder', async () => {
    const w = await start({ 'src/idea/SPEC.md': spec('idea'), 'src/idea/unit.json': blank('idea') });
    w.pull({ number: 1, commits: [{ message: signed('feat: b', A), files: without(unit('src/b', 'b'), 'unit.json') }] });
    assert.equal((await w.record()).code, 0);
    assert.equal(w.json('src/b/unit.json').id, 'b');
    assert.equal(w.json('src/b/unit.json').built.model, 'vendor-a/model-5');
    assert.equal(w.json('src/idea/unit.json').built.model, null);
    assert.match(w.json('src/idea/unit.json').spec, /^sha256:/);
  });
});

describe('unit-record: pushes it did not see', () => {
  // The push between them had its run cancelled, or lost.
  it('records a merge whose own run never happened, though a score was written since', async () => {
    const w = await recorded();
    w.pull({ number: 2, commits: [{ message: signed('feat: faster', { model: 'vendor-c/model-1' }), files: code(3) }] });
    w.commit('chore: scores', { [RECORD]: `${JSON.stringify({ ...w.json(RECORD), strength: 50 }, null, 2)}\n` });
    w.push();
    const before = w.head();
    w.pull({ number: 3, commits: [{ message: 'docs: readme', files: { README: 'hi\n' } }] });
    assert.equal((await w.record({ BEFORE: before })).code, 0);
    assert.equal(w.json(RECORD).built.model, 'vendor-c/model-1');
    assert.equal(w.json(RECORD).strength, 50);
  });

  it('keeps the builder of a unit that only moved', async () => {
    const w = await recorded();
    const record = w.json(RECORD);
    w.pull({ number: 2, commits: [{ message: signed('refactor: move', { model: 'mover/model-1' }), move: [CART, 'packages/cart'] }] });
    const r = await w.record();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /up to date/);
    assert.deepEqual(w.json('packages/cart/unit.json'), record);
    // And still finds a change that stands behind the move.
    w.commit('chore: blank it', { 'packages/cart/unit.json': blank('shop.cart') });
    w.push();
    assert.equal((await w.record()).code, 0);
    assert.equal(w.json('packages/cart/unit.json').built.model, 'vendor-a/model-5');
  });
});

describe('unit-record: who wrote it', () => {
  it('calls a commit of this push that names no model a person\'s, and an older one unknown', async () => {
    const w = await start({ ...unit('src/old', 'old'), ...unit(CART, 'shop.cart') });
    w.pull({ number: 1, commits: [{ message: signed('feat: named', A), files: { 'src/old/src/index.ts': 'export const old = 2;\n' } }] });
    const before = w.head();
    w.pull({ number: 2, commits: [{ message: 'feat: by hand', files: code(9) }] });
    assert.equal((await w.record({ BEFORE: before })).code, 0);
    assert.equal(w.json(RECORD).built.model, 'person');
    assert.equal(w.json(RECORD).built.tool, 'unknown');
    assert.equal(w.json(RECORD).acceptance_tests_by, 'unknown', 'the tests are from before this push');
    assert.equal(w.json('src/old/unit.json').built.model, 'vendor-a/model-5', 'history names this one');
    assert.equal(w.json('src/old/unit.json').acceptance_tests_by, 'unknown');
  });

  it('names every writer once, in order', async () => {
    const w = await recorded();
    w.pull({
      number: 2,
      commits: [
        { message: signed('feat: 1', { model: 'claude-opus-5-6' }), files: code(3) },
        { message: signed('feat: 2', { coAuthor: 'Claude Opus 5.6 <noreply@anthropic.com>' }), files: code(4) },
        { message: 'feat: 3', files: code(5) },
      ],
    });
    assert.equal((await w.record()).code, 0);
    assert.equal(w.json(RECORD).built.model, 'claude-opus-5-6, person');
  });

  it('does not name whoever merged the default branch into the pull request', async () => {
    const w = await recorded();
    const theirs = w.pull({ number: 2, commits: [{ message: signed('feat: theirs', B), files: code(5) }] });
    assert.equal((await w.record({ PUSH: 'true' })).code, 0);
    w.pull({ number: 3, commits: [{ message: signed('feat: mine', A), files: code(6) }] });
    const entry = (sha: string, parents: string[], message: string) => ({ sha, parents: parents.map((parent) => ({ sha: parent })), commit: { message, author: { name: 'x', email: 'x@y' } } });
    const list = [entry(theirs, ['x', 'y'], 'Merge main'), entry(git(w.root, ['rev-parse', 'pr-3']), ['x'], signed('feat: mine', A))];
    w.api.answer = (pathname) => (pathname === '/pulls/3/commits' ? [200, list] : undefined);
    assert.equal((await w.record()).code, 0);
    assert.equal(w.json(RECORD).built.model, A.model);
  });

  it('fills in only the blank fields of a record that somebody began', async () => {
    const w = await recorded();
    const record = w.json(RECORD);
    const { date } = record.built;
    Object.assign(record.built, { model: 'vendor-x/by-hand', date: null });
    w.commit('chore: correct the record', { [RECORD]: `${JSON.stringify(record, null, 2)}\n` });
    assert.equal((await w.record()).code, 0);
    assert.deepEqual([w.json(RECORD).built.model, w.json(RECORD).built.date], ['vendor-x/by-hand', date]);
  });

  it('writes unknown for a change that only a merge commit made', async () => {
    const w = await recorded();
    const base = w.head();
    w.pull({ number: 2, merge: 'merge', commits: [{ message: signed('docs: x', A), files: { README: 'x\n' } }] });
    // The conflict resolution changed the unit; no commit of the pull request did.
    w.amend(code(7));
    w.api.answer = (pathname) => (pathname === `/commits/${w.head()}/pulls` ? [200, [{ number: 2, merged_at: 'x', merge_commit_sha: w.head() }]] : undefined);
    const r = await w.record({ BEFORE: base });
    assert.equal(r.code, 0, r.out);
    assert.equal(w.json(RECORD).built.model, 'unknown');
  });

  it('leaves an empty test file to whoever writes the tests', async () => {
    const w = await start();
    w.pull({
      number: 1,
      commits: [
        { message: signed('feat: unit', A), files: { ...unit(CART, 'shop.cart'), [`${CART}/acceptance/cart.test.ts`]: "// CART-1\nit.todo('CART-1 …');\n" } },
        { message: signed('test: cart', B), files: tests('real') },
      ],
    });
    assert.equal((await w.record()).code, 0);
    assert.equal(w.json(RECORD).acceptance_tests_by, 'vendor-b/model-7');
  });

  describe('without a pull request', () => {
    it('reads the commit itself', async () => {
      const w = await recorded();
      w.commit(signed('fix: straight to main', { model: 'vendor-c/model-1' }), code(3));
      w.push();
      assert.equal((await w.record()).code, 0);
      assert.equal(w.json(RECORD).built.model, 'vendor-c/model-1');
    });

    it('reads the commits a merge brought', async () => {
      const w = await recorded();
      git(w.root, ['checkout', '-q', '-b', 'side']);
      w.commit(signed('fix: on a branch', { model: 'vendor-c/model-1' }), code(3));
      git(w.root, ['checkout', '-q', 'main']);
      git(w.root, ['merge', '-q', '--no-ff', '-m', "Merge branch 'side'", 'side'], { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@y', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@y' });
      w.push();
      assert.equal((await w.record()).code, 0);
      assert.equal(w.json(RECORD).built.model, 'vendor-c/model-1');
    });
  });
});

describe('unit-record: trailers', () => {
  const who = (message: string, author = PERSON) => writerOf({ message, author }, ['noreply@anthropic.com']);

  it('takes AI-Model first, then a co-author by address, then the author, else nobody', () => {
    const both = 'feat: x\n\nAI-Model: vendor/m-1\nAI-Tool: agent@1\nCo-Authored-By: Claude <noreply@anthropic.com>\nAI-Session: abc';
    assert.deepEqual(who(both), { models: ['vendor/m-1'], tools: ['agent@1'], sessions: ['abc'] });
    assert.deepEqual(who('x\n\nCo-authored-by: Jan <jan@example.com>\nco-authored-by: Claude Opus 5.6 <NoReply@Anthropic.com>').models, ['Claude Opus 5.6']);
    // A hosted agent commits as itself, with no trailer at all.
    assert.deepEqual(who('feat: x', { name: 'Claude', address: 'noreply@anthropic.com' }).models, ['Claude']);
    assert.deepEqual(who('x\n\nCo-authored-by: Jan <jan@example.com>'), { models: [], tools: [], sessions: [] });
  });

  it('reads the last paragraphs, not the subject or the prose', () => {
    assert.deepEqual(readTrailers('AI-Model: subject'), []);
    assert.deepEqual(readTrailers('x\n\nAI-Model: quoted\nin a sentence.\n\nAI-Tool: a\n\n\nAI-Session: b\r\n'), [
      { key: 'ai-tool', value: 'a' },
      { key: 'ai-session', value: 'b' },
    ]);
    assert.deepEqual(readTrailers('x\n\nAI-Model: long\n  name\n(cherry picked from commit abc)'), [{ key: 'ai-model', value: 'long name' }]);
  });

  it('takes two spellings of a name for one', () => {
    assert.equal(joinNames(['Claude Opus 5.6', 'claude-opus-5-6', 'other']), 'Claude Opus 5.6, other');
  });
});

describe("unit-record: GitHub's answers", () => {
  const merged = async () => {
    const w = await recorded();
    w.pull({ number: 2, commits: [{ message: signed('feat: x', { model: 'vendor-c/model-1' }), files: code(3) }] });
    return w;
  };

  // The list of a commit's pull requests can lag the merge.
  it('finds the pull request by the number in the subject when the list is still empty', async () => {
    const w = await merged();
    w.api.answer = (pathname) => (pathname.endsWith('/pulls') ? [200, []] : undefined);
    assert.equal((await w.record()).code, 0);
    assert.equal(w.json(RECORD).built.model, 'vendor-c/model-1');
  });

  it('does not take a refusal for the lack of a pull request', async () => {
    const w = await merged();
    w.api.answer = (pathname) => (pathname.endsWith('/pulls') ? [200, []] : pathname === '/pulls/2' ? [403, { message: 'rate limit' }] : undefined);
    const r = await w.record();
    assert.equal(r.code, 1);
    assert.match(r.out, /GitHub answered HTTP 403 for \/pulls\/2/);
  });

  it('does not believe a number whose pull request has another merge commit', async () => {
    const w = await recorded();
    w.commit('fix: as in the old one (#1)', code(3));
    w.push();
    assert.equal((await w.record()).code, 0);
    assert.equal(w.json(RECORD).built.model, 'person');
  });

  it('tries again when GitHub fails, and not for ever', async () => {
    const w = await merged();
    let failures = 2;
    w.api.answer = () => (failures-- > 0 ? [502, 'Bad Gateway'] : undefined);
    assert.equal((await w.record()).code, 0);
    assert.equal(w.json(RECORD).built.model, 'vendor-c/model-1');
    git(w.root, ['checkout', '-q', '.']);
    failures = 99;
    const r = await w.record();
    assert.equal(r.code, 1);
    assert.equal(failures, 96);
    assert.match(r.out, /^::error title=Unit records::The GitHub API did not answer \/commits\/.*HTTP 502$/m);
  });

  it('writes nothing at all when one answer is missing', async () => {
    const w = await start({ ...unit('src/a', 'a'), ...unit('src/b', 'b') });
    w.pull({ number: 1, commits: [{ message: signed('feat: a', A), files: { 'src/a/src/index.ts': '1\n' } }] });
    const last = w.pull({ number: 2, commits: [{ message: signed('feat: b', A), files: { 'src/b/src/index.ts': '1\n' } }] });
    for (const answer of [[403, { message: 'rate limit' }], [404, {}], [200, { message: 'odd' }], [200, 'not json']] as const) {
      w.api.answer = (pathname) => (pathname === `/commits/${last}/pulls` ? answer : undefined);
      const r = await w.record();
      assert.equal(r.code, 1, String(answer));
      assert.match(r.out, /^::error title=Unit records::GitHub/m);
      assert.equal(git(w.root, ['status', '--porcelain']), '');
    }
  });

  it('reads every page', async () => {
    const w = await recorded();
    const many = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`docs/${String(i).padStart(3, '0')}.md`, 'x\n']));
    const commits = Array.from({ length: 101 }, (_, i) => ({ message: `chore: ${i}`, files: { README: `${i}\n` } }));
    w.pull({ number: 2, commits: [...commits, { message: signed('feat: last', { model: 'vendor-c/model-1' }), files: { ...many, ...code(3) } }] });
    assert.equal((await w.record()).code, 0);
    assert.equal(w.json(RECORD).built.model, 'vendor-c/model-1');
  });

  it('sends the token, and prints it nowhere', async () => {
    const w = await merged();
    const r = await w.record({ API_TOKEN: 'secret-value' });
    assert.equal(w.api.requests.at(-1)!.headers.authorization, 'Bearer secret-value');
    assert.doesNotMatch(r.out + r.summary + r.output, /secret-value/);
  });
});

describe('unit-record: text others wrote', () => {
  it('starts no workflow command and no Markdown from a trailer or a folder', async () => {
    const w = await start();
    const dir = '::error::a|b `$(touch pwned)`\n::warning::c';
    w.pull({ number: 1, commits: [{ message: signed('feat: x', { model: 'm|1 ##[error]x <img src=x>\u001b[31m' }), files: unit(dir, 'odd') }] });
    const r = await w.record({ PUSH: 'true' });
    assert.equal(r.code, 0, r.out);
    assert.equal(w.json(`${dir}/unit.json`).built.model, 'm|1 ## [error]x <img src=x> [31m');
    for (const line of r.lines) assert.doesNotMatch(line, /^\s*::|##\[|\n/);
    assert.match(r.summary, /^\| ::error::a\\\|b \\`\$\\\(touch pwned\\\)\\` ::warning::c\/unit\.json \| built\.model \| blank \| m\\\|1 \\#\\# \\\[error\\\]x \\<img src=x\\> /m);
    assert.equal(git(w.origin, ['show', '--format=', '--name-only', '-z', 'main']), `${dir}/unit.json\0`);
    assert.ok(!existsSync(path.join(w.root, 'pwned')));
  });

  it('prints no control character from a folder\'s name', async () => {
    const dir = 'src/a\u001b[2Jb';
    const w = await start(unit(dir, 'odd'));
    writeFileSync(path.join(w.root, dir, 'unit.json'), '{');
    const r = await w.record();
    assert.equal(r.code, 1);
    assert.equal(r.out, '::error title=Unit records::src/a [2Jb/unit.json is not a JSON object. Correct it, and the next run fills it in.');
  });

  it('refuses a record that is not a JSON object, or is a link', async () => {
    const w = await recorded();
    for (const text of ['{', 'null', '[]']) {
      writeFileSync(path.join(w.root, RECORD), text);
      const r = await w.record();
      assert.equal(r.code, 1, text);
      assert.match(r.out, /src\/cart\/unit\.json is not a JSON object/);
    }
    writeFileSync(path.join(w.top, 'elsewhere.json'), blank('shop.cart'));
    rmSync(path.join(w.root, RECORD));
    symlinkSync(path.join(w.top, 'elsewhere.json'), path.join(w.root, RECORD));
    assert.equal((await w.record()).code, 1);
    assert.equal(readFileSync(path.join(w.top, 'elsewhere.json'), 'utf8'), blank('shop.cart'));
  });
});

describe('unit-record: the push', () => {
  const merged = async () => {
    const w = await start(unit(CART, 'shop.cart'));
    w.pull({ number: 1, commits: [{ message: signed('feat: x', A), files: code(2) }] });
    return w;
  };
  const tip = (w: World, format = '%H') => git(w.origin, ['log', '-1', `--format=${format}`, 'main']);

  it('pushes one commit with the records and nothing else', async () => {
    const w = await merged();
    const before = w.head();
    w.write({ README: 'left behind by a build\n' });
    const r = await w.record({ PUSH: 'true', COMMIT_MESSAGE: 'chore: records' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.output, /^changed=true\npushed=true$/m);
    assert.equal(tip(w, '%P %an %s'), `${before} github-actions[bot] chore: records`);
    assert.equal(git(w.origin, ['show', '--format=', '--name-only', 'main']), RECORD);
  });

  it('refuses a run on another branch, or on a commit that is not its own', async () => {
    const w = await merged();
    const before = tip(w);
    for (const env of [{ GITHUB_REF: 'refs/heads/feature' }, { GITHUB_SHA: 'a'.repeat(40) }]) {
      const r = await w.record({ PUSH: 'true', ...env });
      assert.equal(r.code, 1);
      assert.match(r.out, /Refusing to push records from .*: only a run on main's own commit may write to main\./);
      assert.deepEqual(r.requests, []);
    }
    assert.equal(tip(w), before);
  });

  // Another job's push starts no run, so nobody else would write the records.
  it('records again on the new tip when the default branch moved, without undoing it', async () => {
    const w = await merged();
    const other = path.join(w.top, 'other');
    git(w.top, ['clone', '-q', w.origin, other]);
    writeFileSync(path.join(other, 'coverage.json'), '{}\n');
    writeFileSync(path.join(other, CART, 'src/index.ts'), 'export const newer = 1;\n');
    git(other, ['add', '-A']);
    git(other, ['-c', 'user.name=x', '-c', 'user.email=x@y', 'commit', '-qm', signed('feat: newer', { model: 'vendor-c/model-1' })]);
    git(other, ['push', '-q', 'origin', 'main']);
    const newer = tip(w);

    const r = await w.record({ PUSH: 'true' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /main moved while this ran; recording again on/);
    assert.equal(tip(w, '%P'), newer);
    assert.equal(JSON.parse(git(w.origin, ['show', `main:${RECORD}`])).built.model, 'vendor-c/model-1');
    assert.equal(git(w.origin, ['show', 'main:coverage.json']), '{}');
  });

  it('retries a refused push, then fails naming the bypass', async () => {
    const w = await merged();
    const before = tip(w);
    const log = path.join(w.top, 'pushes');
    const hook = path.join(w.origin, 'hooks', 'pre-receive');
    const refuse = (n: number) => {
      writeFileSync(log, '');
      writeFileSync(hook, `#!/bin/sh\necho x >> "${log}"\n[ "$(wc -l < "${log}")" -gt ${n} ] || { echo "protected branch" >&2; exit 1; }\n`);
      chmodSync(hook, 0o755);
    };
    refuse(99);
    const r = await w.record({ PUSH: 'true' });
    assert.equal(r.code, 1);
    assert.equal(readFileSync(log, 'utf8'), 'x\n'.repeat(5));
    assert.match(r.out, /protected branch/);
    assert.match(r.out, /::error title=Unit records::Could not push the records after 5 attempts\. If main is protected, let GitHub Actions bypass/);
    assert.equal(tip(w), before);

    git(w.root, ['reset', '-q', '--hard', before]);
    refuse(1);
    assert.match((await w.record({ PUSH: 'true' })).out, /Pushed on attempt 2\./);
    assert.equal(tip(w, '%P'), before);
  });

  it('learns the default branch from origin when the event does not name it', async () => {
    const w = await merged();
    assert.equal((await w.record({ PUSH: 'true', DEFAULT_BRANCH: '' })).code, 0);
    assert.equal(tip(w, '%an'), 'github-actions[bot]');
  });
});

describe('unit-record: the checkout and the inputs', () => {
  it('refuses a checkout without history, which would name the last commit for everything', async () => {
    const w = await recorded();
    const shallow = path.join(w.top, 'shallow');
    git(w.top, ['clone', '-q', '--depth=1', `file://${w.origin}`, shallow]);
    rmSync(w.root, { recursive: true });
    renameSync(shallow, w.root);
    const r = await w.record();
    assert.equal(r.code, 1);
    assert.match(r.out, /Check out with fetch-depth: 0/);
  });

  it('refuses inputs it does not know', async () => {
    const w = await start();
    for (const [env, message] of [
      [{ MODE: 'warn' }, /mode must be one of record, check, report/],
      [{ PUSH: 'yes' }, /push must be true or false/],
      [{ MODE: 'check', PUSH: 'true', PULL_REQUEST: '1' }, /push needs mode: record/],
      [{ API_TOKEN: '' }, /github-token is empty/],
      [{ UNIT_PATH: 'nowhere' }, /path "nowhere" does not exist/],
      [{ MODE: 'check' }, /this run has none/],
    ] as const) {
      const r = await w.record(env);
      assert.equal(r.code, 1);
      assert.match(r.out, message);
    }
  });

  it('looks for units only where it is told to', async () => {
    const w = await start({ ...unit('src/a', 'a'), ...unit('templates/b', 'b'), ...unit('src/old/c', 'c') });
    assert.equal((await w.record({ UNIT_PATH: 'src', IGNORE: 'src/old' })).code, 0);
    assert.equal(git(w.root, ['status', '--porcelain']), ' M src/a/unit.json');
  });
});

describe('unit-record: the action', () => {
  const action = readAction('unit-record');
  const step = findStep(action, 'Keep the unit records');

  it('passes every input through the environment, and names every output', async () => {
    assert.equal(step.run.trim(), 'node "${GITHUB_ACTION_PATH}/unit-record.ts"');
    for (const input of Object.keys(action.inputs)) {
      assert.ok(Object.values(step.env).includes(`\${{ inputs.${input} }}`), `${input} reaches the script`);
    }
    const w = await recorded();
    const names = [(await w.record()).output, (await w.check(1)).output].join('').match(/^\w+(?==)/gm);
    assert.deepEqual(Object.keys(action.outputs).sort(), [...new Set(names)].sort());
  });

  it('runs as a process', () => {
    const r = runStep(step, { env: { GITHUB_ACTION_PATH: path.join(REPO_ROOT, 'actions', 'unit-record'), MODE: 'nothing', GITHUB_ACTIONS: 'true' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /^::error title=Unit records::mode must be one of/m);
  });
});

describe('unit-record: unit-record.yml', () => {
  const action = readAction('unit-record');
  const workflow = readWorkflow('unit-record.yml');
  const job = workflow.jobs.record;
  // PyYAML reads the key `on` as the boolean true; yq keeps it.
  const call = (workflow.on ?? workflow.true).workflow_call;
  const named = (name: string) => job.steps.find((s) => s.name === name)!;
  const last = named('Fill in the records and push them');

  it('may write contents in its one job only, and has a time limit', () => {
    assert.deepEqual(Object.keys(workflow.jobs), ['record']);
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.deepEqual(job.permissions, { contents: 'write', 'pull-requests': 'read' });
    assert.equal(job['timeout-minutes'], '${{ inputs.timeout-minutes }}');
    assert.equal(call.inputs['timeout-minutes'].default, 10);
  });

  it('checks out the whole history and keeps the credentials, which the push needs', () => {
    assert.deepEqual(named('Checkout').with, { 'fetch-depth': 0 });
  });

  it('runs no code of the caller\'s beside the token that can write', () => {
    assert.deepEqual(job.steps.map((s) => s.name), ['Checkout', 'Setup Node.js', 'Fill in the records and push them']);
    assert.deepEqual(job.steps.filter((s) => s.run), []);
    assert.equal(named('Setup Node.js').with['package-manager-cache'], false);
  });

  it('pins every action by commit SHA, this repository\'s own by one', () => {
    for (const s of job.steps) assert.match(s.uses, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, s.uses);
    assert.match(last.uses, /^monkilabs\/\.github\/actions\/unit-record@/);
  });

  it('records and pushes, with the action\'s own defaults', () => {
    const passed = ['path', 'ignore', 'ai-addresses', 'commit-message'];
    assert.deepEqual(last.with, { mode: 'record', push: 'true', ...Object.fromEntries(passed.map((input) => [input, `\${{ inputs.${input} }}`])) });
    for (const input of passed) assert.equal(call.inputs[input].default, action.inputs[input].default, input);
    for (const name of ['changed', 'pushed']) {
      assert.equal(call.outputs[name].value, `\${{ jobs.record.outputs.${name} }}`);
      assert.equal(job.outputs[name], `\${{ steps.${last.id}.outputs.${name} }}`);
    }
  });
});
