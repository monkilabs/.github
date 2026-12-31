// unit-record, mode: check and report, on open pull requests made with real
// git (unit-world.ts).
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { readException } from '../actions/unit-record/check.ts';
import { cleanUp } from './harness.ts';
import { TEST, blank, git, signed, spec, unit, without, world, type Files, type NewCommit, type World } from './unit-world.ts';

const open: World[] = [];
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
const A = { model: 'vendor-a/model-5', session: 's-1' };
const B = { model: 'vendor-b/model-7', session: 's-2' };
const code = (text: unknown) => ({ [`${CART}/src/index.ts`]: `export const total = ${text};\n` });
const tests = (text: string) => ({ [`${CART}/acceptance/cart.test.ts`]: `${TEST}// ${text}\n` });
const filled = (id: string) => {
  const record = JSON.parse(blank(id));
  return JSON.stringify({ ...record, spec: 'sha256:0', built: { ...record.built, model: 'm', tool: 't', date: '2026-12-01' }, acceptance_tests_by: 'n' });
};
const recorded = (dir = CART, id = 'shop.cart', risk?: string): Files => ({ ...unit(dir, id, risk), [`${dir}/unit.json`]: filled(id) });

const BOTH = /^::error file=src\/cart\/SPEC\.md,line=1,title=One session wrote the code and its tests::shop\.cart: /m;
const UNDECIDED = /^::warning file=src\/cart\/SPEC\.md,line=1,title=Cannot tell who wrote the tests::shop\.cart: /m;

/** Checks an open pull request with these commits, against a repository with these files. */
async function check(
  commits: NewCommit[],
  { files = recorded(), env, merge = 'open', prepare = () => {} }: { files?: Files; env?: NodeJS.ProcessEnv; merge?: Parameters<World['pull']>[0]['merge']; prepare?: (w: World) => unknown } = {},
) {
  const w = await start(files);
  w.pull({ number: 7, commits, merge });
  await prepare(w);
  return { ...(await w.check(7, env)), w };
}
const apart = [
  { message: signed('feat: code', A), files: code(2) },
  { message: signed('test: cart', B), files: tests('two') },
];
const together = [{ message: signed('feat: all at once', A), files: { ...code(2), ...tests('two') } }];

describe('unit-record check: who wrote the code and the tests', () => {
  it('passes two sessions, and says that it judged them', async () => {
    const r = await check(apart);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.lines, ['1 unit, 0 problems.', '1 unit had both code and acceptance tests changed: 1 by separate sessions, as their commits say.']);
    assert.equal(r.output, 'problems=0\nundecided=0\n');
  });

  it('fails one commit that touches both', async () => {
    const r = await check(together);
    assert.equal(r.code, 1);
    assert.match(r.out, BOTH);
    assert.match(r.out, /One commit wrote both \([0-9a-f]{8}\)\. Have another session write the acceptance tests, from SPEC\.md and the contract alone/);
    assert.equal(r.output, 'problems=1\nundecided=0\n');
    assert.match(r.summary, /^- \*\*One session wrote the code and its tests\*\*: shop\.cart/m);
  });

  it('fails two commits of one session, in either order', async () => {
    for (const commits of [
      [{ message: signed('a', A), files: code(2) }, { message: signed('b', { session: 's-1' }), files: tests('two') }],
      [{ message: signed('a', A), files: tests('two') }, { message: signed('b', B), files: code(2) }, { message: signed('c', A), files: code(3) }],
    ]) {
      const r = await check(commits);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, BOTH);
      assert.match(r.out, /One session wrote both \([0-9a-f]{8}, [0-9a-f]{8}\)/);
      assert.doesNotMatch(r.out, /s-1/, 'the id stays in the commit');
    }
  });

  it('cannot tell when a commit names no session: a warning, not a failure, and not a pass', async () => {
    for (const nameless of [0, 1]) {
      const r = await check(apart.map((c, i) => (i === nameless ? { ...c, message: signed('x', { model: 'vendor-a/model-5' }) } : c)));
      assert.equal(r.code, 0);
      assert.match(r.out, UNDECIDED);
      assert.match(r.out, /name no AI-Session: [0-9a-f]{8}, so nothing shows/);
      assert.match(r.lines.at(-1)!, /0 by separate sessions, as their commits say; 1 UNDECIDED, which is not a pass\.$/);
      assert.equal(r.output, 'problems=0\nundecided=1\n');
    }
  });

  it('asks a unit of every risk', async () => {
    assert.equal((await check(together, { files: recorded(CART, 'shop.cart', 'critical') })).code, 1);
    assert.equal((await check(together, { files: recorded(CART, 'shop.cart', 'hihg') })).code, 1);
    const low = await check(together, { files: recorded(CART, 'shop.cart', 'low') });
    assert.equal(low.code, 1, low.out);
    assert.match(low.out, BOTH);
  });

  it('has nothing to ask when only one of the two changed, or each in another unit', async () => {
    const r = await check([{ message: 'code only', files: { ...code(2), 'src/b/acceptance/b.test.ts': `${TEST}//\n` } }], { files: { ...recorded(), ...recorded('src/b', 'b') } });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /0 units had both/);
    assert.ok(!r.requests.some((url) => url.endsWith('/commits')), 'no commit was read');
  });

  it('does not ask about tests that were changed and changed back', async () => {
    const r = await check([...together, { message: signed('undo', A), files: { [`${CART}/acceptance/cart.test.ts`]: TEST } }]);
    assert.equal(r.code, 0, r.out);
  });

  it('only warns in report mode', async () => {
    const r = await check(together, { env: { MODE: 'report' } });
    assert.equal(r.code, 0);
    assert.match(r.out, /^::warning file=src\/cart\/SPEC\.md,line=1,title=One session wrote/m);
    assert.doesNotMatch(r.out, /::error/);
    assert.equal(r.output, 'problems=1\nundecided=0\n');
  });

  it('lets a unit move, and still sees who wrote what before the move', async () => {
    const move: NewCommit = { message: signed('refactor: move', A), move: [CART, 'packages/cart'] };
    assert.equal((await check([move])).code, 0);
    const r = await check([...together, move]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /title=One session wrote/);
  });

  it('does not count the empty test file a generator leaves, but does count a real one', async () => {
    const shell = "// Each title starts with the ID, such as CART-1.\ndescribe('cart', () => {\n  it.todo('CART-1 …');\n});\n";
    const scaffold = (text: string) => ({ message: signed('feat: unit', A), files: { ...unit(CART, 'shop.cart'), [`${CART}/acceptance/cart.test.ts`]: text } });
    const written = await check([scaffold(shell), { message: signed('test: cart', B), files: tests('real') }], { files: { README: '' } });
    assert.equal(written.code, 0, written.out);
    assert.match(written.out, /1 by separate sessions/);
    assert.equal((await check([scaffold(TEST), { message: signed('test: cart', B), files: tests('real') }], { files: { README: '' } })).code, 1);
  });

  it('cannot tell when a merge commit made the change', async () => {
    const w = await start(recorded());
    const base = w.head();
    w.pull({ number: 7, commits: [{ message: signed('code', A), files: code(2) }], merge: 'open' });
    // The branch merges the default branch, and its merge commit edits the tests.
    git(w.root, ['checkout', '-q', 'main']);
    w.commit('docs: x', { README: 'x\n' });
    w.push();
    git(w.root, ['checkout', '-q', 'pr-7']);
    git(w.root, ['merge', '-q', '--no-ff', '-m', 'Merge main', 'main'], { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@y', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@y' });
    const tip = w.amend(tests('two'));
    w.pull({ number: 8, commits: [], merge: 'open' });
    Object.assign(w.pulls.get(8)!, { base, tip });
    const r = await w.check(8);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /src\/cart\/acceptance\/cart\.test\.ts changed only in a merge commit/);
    assert.match(r.output, /^undecided=1$/m);
  });

  it('cannot tell when GitHub may have cut the list', async () => {
    const w = await start(recorded());
    w.pull({ number: 7, commits: apart, merge: 'open' });
    const parents = [{ sha: 'x' }, { sha: 'y' }];
    // 248 merge commits beside the two real ones: 250 is where GitHub stops.
    const filler = Array.from({ length: 248 }, () => ({ sha: '0'.repeat(40), parents, commit: { message: 'Merge main' } }));
    let real: object[];
    w.api.answer = (pathname, query) => {
      if (pathname !== '/pulls/7/commits') return undefined;
      const all = [...real, ...filler];
      return [200, all.slice((Number(query.get('page')) - 1) * 100, Number(query.get('page')) * 100)];
    };
    real = git(w.root, ['rev-list', '--reverse', 'main..pr-7']).split('\n').map((sha, i) => ({ sha, parents: [{ sha: 'x' }], commit: { message: apart[i].message, author: { name: 'x', email: 'x@y' } } }));
    const r = await w.check(7);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /larger than GitHub lists/);
  });
});

describe('unit-record check: blank records', () => {
  const docs = [{ message: 'docs: x', files: { README: 'x\n' } }];
  const BLANK = /^::error file=src\/cart\/unit\.json,line=1,title=Blank unit record::src\/cart\/unit\.json is blank \(spec, built\.model, built\.tool, built\.date, acceptance_tests_by\), and the unit is older/m;

  it('fails on a unit that was there before, whatever the pull request changes', async () => {
    const r = await check(docs, { files: unit(CART, 'shop.cart') });
    assert.equal(r.code, 1);
    assert.match(r.out, BLANK);
    assert.match(r.out, /start it by hand there, then run this check again/);
  });

  it('fails on a missing record, and on one that is blank in part', async () => {
    const missing = await check(docs, { files: without(unit(CART, 'shop.cart'), 'unit.json') });
    assert.equal(missing.code, 1);
    assert.match(missing.out, /^::error file=src\/cart\/SPEC\.md,line=1,title=Blank unit record::There is no src\/cart\/unit\.json/m);
    const part = JSON.parse(filled('shop.cart'));
    part.acceptance_tests_by = null;
    assert.match((await check(docs, { files: { ...recorded(), [RECORD]: JSON.stringify(part) } })).out, /is blank \(acceptance_tests_by\)/);
  });

  it('passes a unit that is new in the pull request', async () => {
    const files = unit(CART, 'shop.cart');
    const r = await check(
      [
        { message: signed('feat', A), files: without(files, 'acceptance') },
        { message: signed('test', B), files: tests('x') },
      ],
      { files: { README: '' } },
    );
    assert.equal(r.code, 0, r.out);
  });

  it('passes code that is new in a unit without any, and tests in one without tests', async () => {
    const record = JSON.parse(blank('shop.cart'));
    record.spec = 'sha256:0';
    const files = { [`${CART}/SPEC.md`]: spec('shop.cart'), [RECORD]: JSON.stringify(record) };
    assert.equal((await check(docs, { files })).code, 0, 'nothing built, so nothing to record');
    assert.equal((await check([{ message: signed('feat', A), files: code(1) }], { files })).code, 0);
  });

  it('passes when the job filled the record in after the branch was cut', async () => {
    const fill = async (w: World) => {
      git(w.root, ['checkout', '-q', 'main']);
      w.commit('chore: record', { [RECORD]: filled('shop.cart') });
      w.push();
      git(w.root, ['checkout', '-q', 'pr-7']);
    };
    const r = await check(docs, { files: unit(CART, 'shop.cart'), prepare: fill });
    assert.equal(r.code, 0, r.out);
  });

  it('fails when the pull request itself blanks the record', async () => {
    const r = await check([{ message: 'chore', files: { [RECORD]: blank('shop.cart') } }], {
      prepare: (w) => git(w.root, ['checkout', '-q', 'pr-7']),
    });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, BLANK);
  });

  // The unit came with the pull request below this one, which has not merged.
  it('passes a unit that is not on the default branch yet', async () => {
    const w = await start({ README: '' });
    w.pull({ number: 6, commits: [{ message: 'feat', files: unit(CART, 'shop.cart') }], merge: 'open' });
    git(w.root, ['checkout', '-q', 'pr-6']);
    w.pull({ number: 7, commits: docs, merge: 'open' });
    git(w.root, ['checkout', '-q', 'pr-7']);
    const r = await w.check(7);
    assert.equal(r.code, 0, r.out);
  });

  it('fails on a record it cannot read', async () => {
    const r = await check(docs, { files: { ...recorded(), [RECORD]: '{' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /title=Unreadable record/);
  });
});

describe('unit-record check: the exception for rule 8', () => {
  const entry = (changes = {}) => {
    const fields = { rule: 8, owner: 'jana', reason: 'One session for now.', until: '2027-03-31', ...changes };
    return `  - ${Object.entries(fields).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}: ${value}`).join('\n    ')}\n`;
  };
  const manifest = (...entries: string[]) => ({ ...recorded(), 'manifest.yaml': `manifesto: "0.3"\nexceptions:\n${entries.join('')}` });

  it('allows one session until the end date, and says so', async () => {
    const r = await check(together, { files: manifest(entry()) });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^::notice file=src\/cart\/SPEC\.md,line=1,title=Allowed by an exception::shop\.cart: One commit wrote both .* until 2027-03-31 \(owner: jana\)\.$/m);
    assert.match(r.lines.at(-1)!, /0 by separate sessions, as their commits say; 1 allowed by an exception\./);
  });

  it('counts the end date itself, and fails from the day after, with or without a unit that needs it', async () => {
    const last = await check(together, { files: manifest(entry({ until: '2026-12-24' })) });
    assert.equal(last.code, 0, last.out);
    const files = manifest(entry({ until: '2026-12-23' }));
    const after = await check(together, { files });
    assert.equal(after.code, 1);
    assert.match(after.out, /^::error file=manifest\.yaml,line=1,title=Exception for rule 8::The exception for rule 8 ended on 2026-12-23\./m);
    assert.match(after.out, BOTH);
    assert.equal((await check(apart, { files })).code, 1);
  });

  it('allows only the units that an exception names', async () => {
    const files = (units: string) => ({ ...recorded(), 'manifest.yaml': `exceptions:\n${entry()}    units: ${units}\n` });
    assert.equal((await check(together, { files: files('[shop.other, shop.cart]') })).code, 0);
    const other = await check(together, { files: files('[shop.other]') });
    assert.equal(other.code, 1);
    assert.match(other.out, BOTH);
  });

  it('fails an incomplete one, and one it cannot read', () => {
    const problems = (text: string) => readException(`exceptions:\n${text}`, '2026-12-24').problems.join('\n');
    assert.match(problems(entry({ owner: undefined })), /^The exception for rule 8 has no owner\. Each one needs rule, owner, reason, until\.$/);
    assert.match(problems(entry({ reason: undefined, until: '""' })), /has no reason and no until\./);
    assert.match(problems(entry({ until: 'soon' })), /ends on "soon", which is not a date/);
    assert.match(problems(entry({ until: '2027-02-30' })), /is not a date/);
    assert.match(problems(entry({ rule: '""' })), /^An exception has no rule\./);
    assert.match(problems('  - later\n'), /^An exception has no rule and no owner/);
    assert.match(problems('  rule: 8\n'), /exceptions is not a list/);
    assert.match(problems('  - rule: 8\n    rule: 9\n'), /Cannot read the exceptions: line 3/);
  });

  it('leaves the other rules to their own checks', () => {
    const read = (text: string) => readException(`exceptions:\n${text}`, '2026-12-24');
    assert.deepEqual(read(entry({ rule: 11, until: '2020-01-01' })), { active: [], problems: [] });
    assert.deepEqual(read('  - gate: Mutation score, End-to-end\n    owner: jana\n    reason: r\n    until: 2020-01-01\n'), { active: [], problems: [] });
    assert.deepEqual(read(entry({ rule: 11 }) + entry({ rule: '"8"' })).active, [{ until: '2027-03-31', owner: 'jana', units: null }]);
    assert.deepEqual(readException('language: go\n', '2026-12-24'), { active: [], problems: [] });
  });

  it('reads the manifest it is given', async () => {
    const r = await check(together, { files: { ...recorded(), 'docs/m.yaml': `exceptions:\n${entry()}` }, env: { MANIFEST: 'docs/m.yaml' } });
    assert.equal(r.code, 0, r.out);
  });
});

describe('unit-record check: the run', () => {
  it('passes a repository without units, and asks GitHub nothing', async () => {
    const r = await check(apart, { files: { README: '' }, prepare: (w) => rmSync(path.join(w.root, 'src'), { recursive: true, force: true }) });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /No unit/);
    assert.deepEqual(r.requests, []);
    assert.equal(r.output, 'problems=0\nundecided=0\n');
  });

  it('starts no workflow command from a file name or an exception', async () => {
    const dir = 'src/a%0A,x::y\nz';
    const files = { ...recorded(dir, 'shop.odd'), 'manifest.yaml': 'exceptions:\n  - rule: 8\n    owner: "::error::x\\n::error::y"\n    reason: r\n    until: 2027-01-01\n' };
    const r = await check([{ message: 'x', files: { [`${dir}/src/index.ts`]: '2\n', [`${dir}/acceptance/cart.test.ts`]: `${TEST}//\n` } }], { files });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.lines.filter((line) => /^\s*::/.test(line)).length, 1);
    assert.match(r.lines[0], /^::notice file=src\/a%250A%2Cx%3A%3Ay%0Az\/SPEC\.md,line=1,title=Allowed by an exception::shop\.odd: .*\(owner: ::error::x ::error::y\)\.$/);
    for (const line of r.lines) assert.doesNotMatch(line, /\n/);
  });
});
