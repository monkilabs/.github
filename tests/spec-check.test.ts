// spec-check. Its functions are tested directly, and its run step through the
// harness, against units written to a scratch directory.
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { REPO_ROOT, cleanUp, findStep, readAction, runStep, scratchDir } from './harness.ts';
import { checkSpecs, idsNamed, main, parseSpec, readConfig } from '../actions/spec-check/check.ts';

afterEach(cleanUp);

/** Writes `files` (relative path -> text) under a new scratch directory. */
function tree(files: Record<string, string>) {
  const root = scratchDir('spec-check-');
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

const FRONT = '---\nid: auth.reset\nrisk: critical\nowner: identity\ndepends_on: []\n---\n';
const SPEC = `${FRONT}
# Password reset

## Requirements

- PWR-1  When someone asks for a reset, the reply is the same whether or not the account exists.
- PWR-2  When a code is used, every other code stops working.

## Always true

- PWR-A1  A code works at most once.
`;
const TESTS = `it('PWR-1 answers the same', () => {});
it('PWR-2 ends the other codes', () => {});
it('PWR-A1 works once', () => {});
`;
const GOOD = { 'src/reset/SPEC.md': SPEC, 'src/reset/acceptance/reset.test.ts': TESTS };

/** The problems in a tree, as "file:line title". */
function problems(files: Record<string, string>, options?: { ignore?: string[] }) {
  const root = tree(files);
  return checkSpecs(root, options).problems.map((p) => `${path.relative(root, p.file!)}:${p.line} ${p.title}`);
}

describe('spec-check: what passes', () => {
  it('passes a repository with no spec', () => {
    assert.deepEqual(problems({ 'README.md': '# Hi\n' }), []);
  });

  it('passes a unit whose tests name every requirement', () => {
    assert.deepEqual(problems(GOOD), []);
    const { units, requirements } = checkSpecs(tree(GOOD));
    assert.equal(units.length, 1);
    assert.equal(requirements, 3);
  });

  it('asks a low-risk unit for no requirement', () => {
    assert.deepEqual(problems({ 'a/SPEC.md': '---\nid: a\nrisk: low\nowner: web\n---\n## Purpose\nA page.\n' }), []);
  });

  it('reads the test files of other languages, in nested folders', () => {
    for (const file of ['test_reset.py', 'reset_test.go', 'ResetTest.java', 'reset.spec.tsx', 'deep/reset.test.mjs']) {
      assert.deepEqual(problems({ 'u/SPEC.md': SPEC, [`u/acceptance/${file}`]: TESTS }), [], file);
    }
  });

  it('leaves a helper in acceptance/ alone', () => {
    assert.deepEqual(problems({ ...GOOD, 'src/reset/acceptance/fixtures.ts': 'export const user = 1;\n' }), []);
  });

  it('ignores hidden folders, node_modules, build output and the ones named', () => {
    const broken = '# no front matter\n';
    assert.deepEqual(
      problems(
        { ...GOOD, '.cache/SPEC.md': broken, 'node_modules/x/SPEC.md': broken, 'dist/SPEC.md': broken, 'templates/unit/SPEC.md': broken },
        { ignore: ['templates/unit'] },
      ),
      [],
    );
  });

  it('does not follow a link to a directory or a spec', () => {
    const root = tree(GOOD);
    symlinkSync(path.join(root, 'src'), path.join(root, 'linked'));
    symlinkSync(path.join(root, 'src/reset/SPEC.md'), path.join(root, 'SPEC.md'));
    assert.equal(checkSpecs(root).units.length, 1);
  });
});

describe('spec-check: requirements and tests', () => {
  it('fails a requirement no test names, on its line', () => {
    assert.deepEqual(problems({ ...GOOD, 'src/reset/acceptance/reset.test.ts': TESTS.replace(/^it\('PWR-2.*\n/m, '') }), [
      'src/reset/SPEC.md:13 Requirement without a test',
    ]);
  });

  it('fails every requirement of a unit with no acceptance folder', () => {
    assert.equal(problems({ 'u/SPEC.md': SPEC }).filter((p) => p.endsWith('Requirement without a test')).length, 3);
  });

  it('does not count a comment, or a skipped test', () => {
    for (const line of ["// it('PWR-2 ends the other codes')", "# PWR-2", " * PWR-2", "it.skip('PWR-2 ends', f)", "test.todo('PWR-2 ends')", "xit('PWR-2 ends', f)", '@pytest.mark.skip(reason="PWR-2")']) {
      const text = TESTS.replace(/^it\('PWR-2.*$/m, line);
      assert.deepEqual(problems({ ...GOOD, 'src/reset/acceptance/reset.test.ts': text }), ['src/reset/SPEC.md:13 Requirement without a test'], line);
    }
  });

  it('tells PWR-1 from PWR-10 and from XPWR-1', () => {
    assert.deepEqual([...idsNamed('PWR-10 XPWR-1 PWR-1-old', new Set(['PWR'])).keys()], ['PWR-10']);
  });

  it('fails a test that names an ID its spec lacks', () => {
    assert.deepEqual(problems({ ...GOOD, 'src/reset/acceptance/reset.test.ts': `${TESTS}it('PWR-9 what?', () => {});\n` }), [
      'src/reset/acceptance/reset.test.ts:4 Unknown requirement',
    ]);
  });

  it('fails an acceptance test that names no requirement', () => {
    assert.deepEqual(problems({ ...GOOD, 'src/reset/acceptance/extra.test.ts': "it('works', () => {});\n" }), [
      'src/reset/acceptance/extra.test.ts:1 Test without a requirement',
    ]);
  });

  it('does not take ids of another shape for requirements', () => {
    assert.deepEqual(problems({ ...GOOD, 'src/reset/acceptance/reset.test.ts': `${TESTS}const encoding = 'UTF-8'; const day = 'ISO-8601';\n` }), []);
  });

  it('fails a requirement without an ID, and a repeated ID in another unit', () => {
    const other = `${FRONT.replace('auth.reset', 'auth.other')}## Requirements\n\n- When it rains, it pours.\n- PWR-1  When …, it does.\n`;
    assert.deepEqual(problems({ ...GOOD, 'src/z/SPEC.md': other, 'src/z/acceptance/z.test.ts': "it('PWR-1', f)\n" }), [
      'src/z/SPEC.md:9 Requirement without an ID',
      'src/z/SPEC.md:10 Repeated requirement ID',
    ]);
  });

  it('fails a standard unit with no requirement', () => {
    assert.deepEqual(problems({ 'a/SPEC.md': '---\nid: a\nrisk: standard\nowner: web\n---\n' }), ['a/SPEC.md:1 No requirements']);
  });
});

describe('spec-check: the spec itself', () => {
  it('asks a unit with a shared spec for no requirement of its own', () => {
    const files = (line: string) => ({
      'src/limit/SPEC.md': `---\nid: shop.limit\nrisk: standard\nowner: jana\n${line}---\n\n## Purpose\n\nHolds back.\n`,
      'src/limit/acceptance/limit.test.ts': "it('RATE-1 answers', () => {});\n",
    });
    assert.deepEqual(problems(files('shared: specs/rate-limit@1.2.0\n')), []);
    assert.deepEqual(problems(files('')), ['src/limit/SPEC.md:1 No requirements', 'src/limit/acceptance/limit.test.ts:1 Test without a requirement']);
  });

  it('fails missing or wrong front matter', () => {
    assert.deepEqual(problems({ 'a/SPEC.md': '# A\n' }), ['a/SPEC.md:1 Spec front matter']);
    const root = tree({ 'a/SPEC.md': '---\nrisk: high\n---\n' });
    assert.deepEqual(checkSpecs(root).problems.map((p) => p.text.split(/[:,]/)[0]), [
      'The spec has no id',
      'risk must be one of critical',
      'The spec has no owner',
    ]);
  });

  it('fails a repeated unit id and an unknown dependency', () => {
    const spec = (deps: string) => `---\nid: a\nrisk: low\nowner: web\ndepends_on: ${deps}\n---\n`;
    assert.deepEqual(problems({ 'a/SPEC.md': spec('[b.gone]'), 'b/SPEC.md': spec('[]') }), [
      'b/SPEC.md:1 Repeated unit id',
      'a/SPEC.md:1 Unknown dependency',
    ]);
  });

  it('reads comments, quotes and both kinds of list in front matter', () => {
    const { front } = parseSpec('---\nid: "a.b"   # stable\ndepends_on:\n  - c.d\n  - e.f\ntags: [x, \'y\']\n---\n');
    assert.deepEqual(front, { id: 'a.b', depends_on: ['c.d', 'e.f'], tags: ['x', 'y'] });
  });

  it('fails an open question wherever it stands, but not one in a code block or where the template explains it', () => {
    const text = `${SPEC}\n## Open questions\n\n- OPEN: how long does a code live?\n\nOPEN: and who pays?\n\n\`\`\`\nOPEN: an example\n\`\`\`\nWrite each one as \`OPEN: …\`.\n- A code is short. OPEN: how short?\n- **OPEN:** and how long?\n`;
    assert.deepEqual(problems({ ...GOOD, 'src/reset/SPEC.md': text }), [21, 23, 29, 30].map((line) => `src/reset/SPEC.md:${line} Open question`));
    assert.deepEqual(parseSpec(`${FRONT}## Requirements\n\n- ABC-1  It answers. OPEN: how fast?\n- OPEN: what else?\n`), {
      ...parseSpec(FRONT),
      requirements: [{ id: 'ABC-1', line: 9 }],
      open: [{ line: 9, text: 'OPEN: how fast?' }, { line: 10, text: 'OPEN: what else?' }],
    });
  });

  it('reads a requirement under every heading, but none from a code block', () => {
    const spec = parseSpec(`${FRONT}## Requirements\n\n\`\`\`md\n- ABC-1  An example.\n\`\`\`\n- ABC-2  Real.\n\n## Limits\n\n- 300 ms\n- ABC-3  95% of replies take less than 300 ms.\n`);
    assert.deepEqual(spec.requirements.map((r) => r.id), ['ABC-2', 'ABC-3']);
    assert.deepEqual(spec.unnumbered, []);
  });

  it('reads nothing from a comment', () => {
    const spec = parseSpec(`${FRONT}## Requirements\n\n<!-- One sentence each. -->\n- ABC-1  Real.\n<!--\n- ABC-2  An example.\nOPEN: guidance, not a question\n-->\n- ABC-3  Real too.\n`);
    assert.deepEqual(spec.requirements.map((r) => r.id), ['ABC-1', 'ABC-3']);
    assert.deepEqual(spec.open, []);
  });

  it('fails a unit.json that is broken or belongs to another unit', () => {
    assert.deepEqual(problems({ ...GOOD, 'src/reset/unit.json': '{"id":"auth.reset"}' }), []);
    assert.deepEqual(problems({ ...GOOD, 'src/reset/unit.json': '{"id":"auth.login"}' }), ['src/reset/unit.json:1 Record of another unit']);
    assert.deepEqual(problems({ ...GOOD, 'src/reset/unit.json': '{' }), ['src/reset/unit.json:1 Unreadable record']);
    assert.deepEqual(problems({ ...GOOD, 'src/reset/unit.json': 'null' }), ['src/reset/unit.json:1 Unreadable record']);
  });

  it('reads a file with Windows line endings, or a byte order mark', () => {
    assert.deepEqual(problems({ 'u/SPEC.md': SPEC.replace(/\n/g, '\r\n'), 'u/acceptance/u.test.ts': TESTS.replace(/\n/g, '\r\n') }), []);
    assert.deepEqual(problems({ 'u/SPEC.md': `\uFEFF${SPEC}`, 'u/acceptance/u.test.ts': TESTS }), []);
  });
});

describe('spec-check: the action', () => {
  const step = findStep(readAction('spec-check'), 'Check the specs');
  const run = (files: Record<string, string>, env: NodeJS.ProcessEnv = {}) =>
    runStep(step, { cwd: tree(files), env: { GITHUB_ACTION_PATH: path.join(REPO_ROOT, 'actions', 'spec-check'), SPEC_PATH: '.', MODE: 'error', IGNORE: '', ...env } });
  const untested = { 'u/SPEC.md': SPEC };

  it('passes a good tree and says what it read', () => {
    const { code, out } = run(GOOD);
    assert.equal(code, 0, out);
    assert.match(out, /1 unit\(s\), 3 requirement\(s\), 0 problem\(s\)\./);
  });

  it('fails with an annotation on the line', () => {
    const { code, out } = run(untested, { GITHUB_ACTIONS: 'true' });
    assert.equal(code, 1);
    assert.match(out, /^::error file=u\/SPEC\.md,line=12,title=Requirement without a test::No test in u\/acceptance\/ names PWR-1\.$/m);
  });

  it('only warns in report mode', () => {
    const { code, out } = run(untested, { GITHUB_ACTIONS: 'true', MODE: 'report' });
    assert.equal(code, 0);
    assert.match(out, /^::warning file=u\/SPEC\.md/m);
    assert.doesNotMatch(out, /::error/);
  });

  it('refuses a mode it does not know, and a path that is not there', () => {
    assert.throws(() => readConfig({ MODE: 'warn' }), /mode must be one of error, report/);
    const { code, out } = run(GOOD, { SPEC_PATH: 'nowhere' });
    assert.equal(code, 1);
    assert.match(out, /path "nowhere" does not exist/);
  });

  it('leaves out the ignored directories', () => {
    assert.equal(run({ ...GOOD, ...untested }, { IGNORE: 'u/' }).code, 0);
  });

  it('keeps a spec’s text from starting a workflow command', () => {
    const lines: string[] = [];
    const root = tree({ 'u/SPEC.md': `${SPEC}\nOPEN: 100%0A::error::x\n`, 'u/acceptance/u.test.ts': TESTS });
    main({ GITHUB_ACTIONS: 'true', SPEC_PATH: '.' }, { cwd: root, log: (line) => lines.push(line) });
    assert.match(lines[0], /100%250A::error::x$/);
  });
});
