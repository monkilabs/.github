// coverage-ratchet. The script's rules run against throwaway workspaces: a
// baseline file and coverage summaries laid out the way a test runner's
// coverage directory writes them, which is the script's whole contract with
// the world, so nothing there is mocked. The floor from the default branch is
// read from a local HTTP server that answers like the GitHub API. The push
// step runs with real git against a local bare repository, and a `sleep` that
// returns at once.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { main } from '../actions/coverage-ratchet/coverage-ratchet.ts';
import { INSTANT_SLEEP, REPO_ROOT, cleanUp, findJobStep, findStep, readAction, readWorkflow, runStep, scratchDir } from './harness.ts';

const action = readAction('coverage-ratchet');
const workflow = readWorkflow('coverage-ratchet.yml');
const ACTION_PATH = path.join(REPO_ROOT, 'actions', 'coverage-ratchet');
const SCRIPT = path.join(ACTION_PATH, 'coverage-ratchet.ts');

afterEach(cleanUp);

const all = (n: number) => ({ lines: n, statements: n, branches: n, functions: n });
const UNKNOWN = { lines: 'Unknown', statements: 'Unknown', branches: 'Unknown', functions: 'Unknown' };

/** A summary metric as Istanbul writes it: the percentage floored to two decimals. */
const counted = (covered: number, total: number) => ({ total, covered, skipped: 0, pct: Math.floor((1000 * 100 * covered) / total / 10) / 100 });
/** The same counts for all four metrics. */
const allCounted = (covered: number, total: number) => ({ lines: counted(covered, total), statements: counted(covered, total), branches: counted(covered, total), functions: counted(covered, total) });

/**
 * A workspace: the baseline file, and each summary under coverage/<dir>, e.g.
 * 'packages/util'. `files` adds any other file by its path.
 */
function workspace(baseline: unknown, summaries: Record<string, object> = {}, files: Record<string, unknown> = {}) {
  const root = scratchDir('ratchet-');
  if (baseline !== undefined) {
    writeFileSync(path.join(root, 'coverage-baseline.json'), typeof baseline === 'string' ? baseline : JSON.stringify(baseline));
  }
  for (const [dir, pcts] of Object.entries(summaries)) {
    const at = path.join(root, 'coverage', dir);
    mkdirSync(at, { recursive: true });
    // A metric is a percentage, or a whole summary entry such as counted() makes.
    const total = Object.fromEntries(Object.entries(pcts).map(([metric, pct]) => [metric, typeof pct === 'object' ? pct : { pct }]));
    writeFileSync(path.join(at, 'coverage-summary.json'), JSON.stringify({ total }));
  }
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

const baselineOf = (root: string) => JSON.parse(readFileSync(path.join(root, 'coverage-baseline.json'), 'utf8'));
const rawBaseline = (root: string) => readFileSync(path.join(root, 'coverage-baseline.json'), 'utf8');

/** Runs the script in `root`, in check mode unless `env` says otherwise. */
async function ratchet(root: string, env: NodeJS.ProcessEnv = {}) {
  const lines: string[] = [];
  const output = path.join(root, '..', `${path.basename(root)}-output`);
  writeFileSync(output, '');
  const code = await main({ env: { MODE: 'check', GITHUB_OUTPUT: output, ...env }, cwd: root, print: (line) => lines.push(line) });
  const unescape = (text: string) => text.replace(/%0A/g, '\n').replace(/%0D/g, '\r').replace(/%25/g, '%');
  const errors = lines.filter((line) => line.startsWith('::error::')).map((line) => unescape(line.slice('::error::'.length)));
  return { code, out: unescape(lines.join('\n')), errors, output: readFileSync(output, 'utf8') };
}

describe('coverage-ratchet: the ratchet', () => {
  it('raises the baseline when coverage improves, rounded to two decimals', async () => {
    const root = workspace({ util: all(80) }, { 'packages/util': { ...all(80), lines: 85.456 } });
    const r = await ratchet(root, { MODE: 'ratchet' });
    assert.equal(r.code, 0, r.out);
    assert.equal(baselineOf(root).util.lines, 85.46);
    assert.match(r.out, /Wrote the new numbers, and the uncovered counts of every project measured, to coverage-baseline\.json/);
    assert.match(r.output, /^changed=true$/m);
  });

  it('leaves the file alone when coverage is unchanged', async () => {
    const root = workspace({ util: all(80) }, { 'packages/util': all(80) });
    const before = rawBaseline(root);
    const r = await ratchet(root, { MODE: 'ratchet' });
    assert.equal(r.code, 0, r.out);
    assert.equal(rawBaseline(root), before);
    assert.match(r.out, /No baseline changes\./);
    assert.match(r.output, /^changed=false$/m);
  });

  // The point of a ratchet: noise may dip below the line without failing, but
  // it must never drag the line down with it.
  it('never lowers the baseline for a drop inside the tolerance', async () => {
    const root = workspace({ util: all(80) }, { 'packages/util': { ...all(80), branches: 79.8, lines: 81 } });
    assert.equal((await ratchet(root, { MODE: 'ratchet' })).code, 0);
    assert.deepEqual(baselineOf(root).util, { ...all(80), lines: 81 });
  });

  it('treats a drop of exactly the tolerance as noise and anything past it as a regression', async () => {
    const atEdge = workspace({ util: all(80) }, { 'packages/util': { ...all(80), branches: 79.7 } });
    assert.equal((await ratchet(atEdge)).code, 0);
    const past = workspace({ util: all(80) }, { 'packages/util': { ...all(80), branches: 79.69 } });
    assert.equal((await ratchet(past)).code, 1);
  });

  it('takes the tolerance from its input', async () => {
    const strict = workspace({ util: all(80) }, { 'packages/util': { ...all(80), branches: 79.9 } });
    assert.equal((await ratchet(strict, { TOLERANCE: '0' })).code, 1);
    const loose = workspace({ util: all(80) }, { 'packages/util': { ...all(80), branches: 79 } });
    assert.equal((await ratchet(loose, { TOLERANCE: '1' })).code, 0);
    const r = await ratchet(loose, { TOLERANCE: 'some' });
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /tolerance must be a number/);
  });

  it('fails a real drop, names the project and metric, and writes nothing, not even the metrics that rose', async () => {
    const root = workspace({ util: all(80) }, { 'packages/util': { ...all(80), branches: 75, lines: 90 } });
    const before = rawBaseline(root);
    const r = await ratchet(root, { MODE: 'ratchet' });
    assert.equal(r.code, 1);
    assert.deepEqual(r.errors, ['util: branches fell from 80 to 75']);
    assert.equal(rawBaseline(root), before);
    assert.match(r.output, /^changed=false$/m);
  });

  it('skips Unknown metrics and accepts numeric strings', async () => {
    const root = workspace({ util: all(80) }, { 'packages/util': { lines: 'Unknown', statements: '82.5', branches: 80, functions: 80 } });
    assert.equal((await ratchet(root, { MODE: 'ratchet' })).code, 0);
    assert.deepEqual(baselineOf(root).util, { ...all(80), statements: 82.5 });
  });

  it('gives a project the baseline has never seen its entry from its first summary', async () => {
    const root = workspace({ util: all(80) }, { 'packages/util': all(80), 'packages/newlib': all(70) });
    assert.equal((await ratchet(root, { MODE: 'ratchet' })).code, 0);
    assert.deepEqual(baselineOf(root), { util: all(80), newlib: all(70) });
  });

  // A run stopped mid-write must leave the old baseline or the new one. A new
  // inode proves the file was replaced by rename, never rewritten in place.
  it('replaces the file by rename and leaves no temp file behind', async () => {
    const root = workspace({ util: all(80) }, { 'packages/util': all(81) });
    const before = statSync(path.join(root, 'coverage-baseline.json')).ino;
    await ratchet(root, { MODE: 'ratchet' });
    assert.notEqual(statSync(path.join(root, 'coverage-baseline.json')).ino, before);
    assert.deepEqual(readdirSync(root).filter((f) => f.endsWith('.tmp')), []);
  });
});

describe('coverage-ratchet: check mode', () => {
  it('writes nothing, even when coverage rose, and says the ratchet records it after the merge', async () => {
    const root = workspace({ util: all(80) }, { 'packages/util': all(90) });
    const before = rawBaseline(root);
    const r = await ratchet(root);
    assert.equal(r.code, 0, r.out);
    assert.equal(rawBaseline(root), before);
    assert.match(r.out, /Check mode writes nothing/);
    assert.match(r.output, /^changed=false$/m);
  });

  it('names every project and metric that fell, one error each', async () => {
    const root = workspace(
      { util: all(80), web: all(70) },
      { 'packages/util': { ...all(80), lines: 70, branches: 60 }, 'apps/web': { ...all(70), functions: 50 } },
    );
    const r = await ratchet(root);
    assert.equal(r.code, 1);
    assert.deepEqual(r.errors, ['util: lines fell from 80 to 70', 'util: branches fell from 80 to 60', 'web: functions fell from 70 to 50']);
  });

  it('writes a table to the step summary', async () => {
    const root = workspace({ util: all(80) }, { 'packages/util': { ...all(80), lines: 75 } });
    const summary = path.join(root, '..', 'summary.md');
    await ratchet(root, { GITHUB_STEP_SUMMARY: summary });
    const text = readFileSync(summary, 'utf8');
    assert.match(text, /\| util \| 80 -> 75 ↓ \| 80 -> 80 = \|/);
    assert.match(text, /- util: lines fell from 80 to 75/);
  });

  it('refuses an unknown mode, and push outside ratchet mode', async () => {
    const root = workspace({ util: all(80) }, { 'packages/util': all(80) });
    assert.match((await ratchet(root, { MODE: 'raise' })).errors.join('\n'), /mode must be 'check' or 'ratchet'/);
    assert.match((await ratchet(root, { PUSH: 'true' })).errors.join('\n'), /push needs mode: ratchet/);
    assert.match((await ratchet(root, { MODE: 'ratchet', PUSH: 'yes' })).errors.join('\n'), /push must be 'true' or 'false'/);
  });
});

describe('coverage-ratchet: where summaries are found', () => {
  for (const [kind, project, dir] of [
    ['an app', 'web', 'apps/web'],
    ['a package', 'util', 'packages/util'],
    ['a root-level project', 'scripts', 'scripts'],
    ['a nested library', 'data', 'libs/shared/data'],
  ]) {
    it(`finds ${kind} under coverage/${dir}`, async () => {
      const root = workspace({ [project]: all(50) }, { [dir]: all(60) });
      assert.equal((await ratchet(root, { MODE: 'ratchet' })).code, 0);
      assert.deepEqual(baselineOf(root)[project], all(60));
    });
  }

  it('reads the summaries from the coverage-dir input', async () => {
    const root = workspace({ util: all(80) }, {}, { 'reports/unit/packages/util/coverage-summary.json': { total: { lines: { pct: 81 } } } });
    assert.equal((await ratchet(root, { MODE: 'ratchet', COVERAGE_DIR: 'reports/unit' })).code, 0);
    assert.equal(baselineOf(root).util.lines, 81);
  });

  it('refuses two summaries for one project name', async () => {
    const root = workspace({ util: all(50) }, { 'apps/util': all(60), 'packages/util': all(60) });
    const r = await ratchet(root);
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /Two coverage summaries for the project "util"/);
  });

  it('refuses a summary that sits directly in the coverage directory', async () => {
    const root = workspace({}, {}, { 'coverage/coverage-summary.json': { total: {} } });
    assert.match((await ratchet(root)).errors.join('\n'), /names no project/);
  });

  it('refuses a summary that is not JSON, naming it', async () => {
    const root = workspace({ util: all(50) }, {}, { 'coverage/packages/util/coverage-summary.json': '{ nope' });
    assert.match((await ratchet(root)).errors.join('\n'), /coverage\/packages\/util\/coverage-summary\.json is not JSON/);
  });
});

// With passWithNoTests, deleting every test in a project makes the run pass,
// and the ratchet is then the only thing left that can notice.
describe('coverage-ratchet: the delete-tests guard', () => {
  it('fails a previously tested project whose run wrote no summary', async () => {
    const r = await ratchet(workspace({ util: all(80) }));
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /util: no coverage summary/);
  });

  it('fails a previously tested project whose summary has no numbers, which is what deleting every test writes', async () => {
    const r = await ratchet(workspace({ util: all(80) }, { 'packages/util': UNKNOWN }));
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /util: its coverage summary has no numbers/);
  });

  it('lets a never-tested project pass with an empty summary', async () => {
    const r = await ratchet(workspace({ util: all(0) }, { 'packages/util': UNKNOWN }));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /util:\s+lines unknown .*\(no numbers\)/);
  });

  it('lets a never-tested project pass without a summary', async () => {
    const r = await ratchet(workspace({ util: all(0) }));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /util:\s+\(not tested\)/);
  });
});

// A pull request's job measures only the projects it affects, so it names
// them; the other projects have no summary, and must not fail for it.
describe('coverage-ratchet: the projects input', () => {
  it('holds every project in the baseline to a summary by default', async () => {
    const r = await ratchet(workspace({ util: all(80), web: all(80) }, { 'packages/util': all(80) }));
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /web: no coverage summary/);
  });

  it('checks the projects it names and leaves the others out of the check and the report', async () => {
    const root = workspace({ util: all(80), web: all(80), ui: all(80) }, { 'packages/util': all(80) });
    const listed = await ratchet(root, { PROJECTS: 'util' });
    assert.equal(listed.code, 0, listed.out);
    assert.doesNotMatch(listed.out, /web|ui:/);

    const missing = await ratchet(root, { PROJECTS: 'util,\nweb' });
    assert.equal(missing.code, 1);
    assert.deepEqual(missing.errors.map((e) => e.split(':')[0]), ['web']);
  });

  it('reads a JSON array of names as the same list', async () => {
    const root = workspace({ util: all(80), web: all(80) }, { 'packages/util': all(80) });
    const missing = await ratchet(root, { PROJECTS: '["util", "web"]' });
    assert.equal(missing.code, 1);
    assert.deepEqual(missing.errors.map((e) => e.split(':')[0]), ['web']);
    assert.equal((await ratchet(root, { PROJECTS: '["util"]' })).code, 0);
  });

  it('refuses a name with a bracket or quote, the pieces of a list split as text', async () => {
    const root = workspace({ util: all(80), web: all(80) }, { 'packages/util': all(80) });
    for (const projects of ['["util",\n"web"]x', '"util" "web"', "['util']"]) {
      const r = await ratchet(root, { PROJECTS: projects });
      assert.equal(r.code, 1, projects);
      assert.match(r.errors.join('\n') + r.out, /bracket or a quote|not a JSON array|array of names/, projects);
    }
  });

  it('with none named, still checks every summary there is, delete-tests guard included', async () => {
    const root = workspace({ util: all(80), web: all(80) }, { 'packages/util': UNKNOWN });
    const r = await ratchet(root, { PROJECTS: '' });
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /util: its coverage summary has no numbers/);
    assert.doesNotMatch(r.out, /web/);
    assert.equal((await ratchet(workspace({ web: all(80) }), { PROJECTS: '' })).code, 0);
  });
});

describe('coverage-ratchet: the baseline file', () => {
  it('must exist, and says how to start one', async () => {
    const r = await ratchet(workspace(undefined, { 'packages/util': all(80) }));
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /coverage-baseline\.json does not exist\. To start, commit it holding \{\}/);
  });

  it('can start empty, and the ratchet fills it', async () => {
    const root = workspace({}, { 'packages/util': all(70) });
    assert.equal((await ratchet(root, { MODE: 'ratchet' })).code, 0);
    assert.deepEqual(baselineOf(root), { util: all(70) });
  });

  it('is read from the baseline input', async () => {
    const root = workspace(undefined, { 'packages/util': all(81) }, { 'ci/coverage.json': { util: all(80) } });
    assert.equal((await ratchet(root, { MODE: 'ratchet', BASELINE: 'ci/coverage.json' })).code, 0);
    assert.equal(JSON.parse(readFileSync(path.join(root, 'ci/coverage.json'), 'utf8')).util.lines, 81);
  });

  it('takes project names that are also object properties, and refuses __proto__', async () => {
    const root = workspace({ util: all(80) }, { 'packages/util': all(80), 'packages/constructor': all(60) });
    assert.equal((await ratchet(root, { MODE: 'ratchet' })).code, 0);
    assert.deepEqual(baselineOf(root).constructor, all(60));
    const r = await ratchet(workspace('{"__proto__": {"lines": 1, "statements": 1, "branches": 1, "functions": 1}}'));
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /"__proto__" is empty, reserved or holds a control character/);
  });

  for (const [why, content, message] of [
    ['not JSON', '{ broken', /is not JSON/],
    ['a list', '[1]', /must map each project to its four metrics/],
    ['missing a metric', JSON.stringify({ util: { lines: 1, statements: 1, branches: 1 } }), /util\.functions must be a number/],
  ] as const) {
    it(`fails when it is ${why}`, async () => {
      const r = await ratchet(workspace(content, { 'packages/util': all(80) }));
      assert.equal(r.code, 1);
      assert.match(r.errors.join('\n'), message);
    });
  }
});

describe('coverage-ratchet: the policy', () => {
  const policy = (exemptions = {}) => ({ target: 95, exemptions });
  const withPolicy = (baseline: unknown, summaries: Record<string, object>, content: unknown) => workspace(baseline, summaries, { 'coverage-policy.json': content });
  const POLICY = { POLICY: 'coverage-policy.json' };

  it('fails a metric under the target that the policy does not exempt, even when the ratchet is happy', async () => {
    const r = await ratchet(withPolicy({ util: all(90) }, { 'packages/util': all(90) }, policy()), POLICY);
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /util: lines is 90, below the 95% target, and the policy does not exempt it/);
  });

  it('holds a project the baseline has never seen to the target, so new code starts there', async () => {
    assert.equal((await ratchet(withPolicy({}, { 'packages/newlib': all(70) }, policy()), POLICY)).code, 1);
  });

  it('lets an exempt metric sit under the target, but still fails it for falling', async () => {
    const exempt = policy({ util: { metrics: ['branches'], reason: 'the entry points are untested' } });
    const steady = withPolicy({ util: { ...all(97), branches: 80 } }, { 'packages/util': { ...all(97), branches: 80.1 } }, exempt);
    assert.equal((await ratchet(steady, { ...POLICY, MODE: 'ratchet' })).code, 0);
    assert.equal(baselineOf(steady).util.branches, 80.1);

    const fell = withPolicy({ util: { ...all(97), branches: 80 } }, { 'packages/util': { ...all(97), branches: 78 } }, exempt);
    const r = await ratchet(fell, POLICY);
    assert.equal(r.code, 1);
    assert.deepEqual(r.errors, ['util: branches fell from 80 to 78']);
  });

  it('only exempts the metrics it names', async () => {
    const exempt = policy({ util: { metrics: ['branches'], reason: 'untested entry points' } });
    const r = await ratchet(withPolicy({ util: all(80) }, { 'packages/util': all(80) }, exempt), POLICY);
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /util: lines is 80, below/);
    assert.doesNotMatch(r.errors.join('\n'), /util: branches is 80, below/);
  });

  it("treats a dip within the tolerance as noise, as the ratchet does", async () => {
    const root = withPolicy({ util: all(95) }, { 'packages/util': { ...all(95), branches: 94.7 } }, policy());
    assert.equal((await ratchet(root, POLICY)).code, 0);
  });

  it('says when an exempt metric has reached the target, so the exemption can go', async () => {
    const exempt = policy({ util: { metrics: ['branches'], reason: 'untested entry points' } });
    const r = await ratchet(withPolicy({ util: all(95) }, { 'packages/util': all(96) }, exempt), POLICY);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /::notice::util branches is at 96%, the target or above: take it out of its exemption/);
  });

  for (const [why, bad, message] of [
    ['no target', { exemptions: {} }, /`target` must be a percentage/],
    ['a target over 100', { target: 120 }, /`target` must be a percentage/],
    ['exemptions that are not a map', { target: 95, exemptions: [] }, /`exemptions` must map projects/],
    ['an exemption without a reason', policy({ util: { metrics: ['lines'], reason: ' ' } }), /util needs a reason for its exemption/],
    ['an exemption naming no metric', policy({ util: { metrics: [], reason: 'x' } }), /util\.metrics must list some of/],
    ['an exemption naming an unknown metric', policy({ util: { metrics: ['lnes'], reason: 'x' } }), /util\.metrics must list some of/],
    ['an exemption for a project that does not exist', policy({ utli: { metrics: ['lines'], reason: 'x' } }), /exempts "utli"/],
  ] as const) {
    it(`refuses a policy with ${why}`, async () => {
      const r = await ratchet(withPolicy({ util: all(99) }, { 'packages/util': all(99) }, bad), POLICY);
      assert.equal(r.code, 1);
      assert.match(r.errors.join('\n'), message);
    });
  }

  it('applies no policy unless the input names one, even with a policy file in the workspace', async () => {
    assert.equal((await ratchet(withPolicy({ util: all(50) }, { 'packages/util': all(50) }, policy()))).code, 0);
  });

  it('fails when the policy it names cannot be read, rather than checking without it', async () => {
    const r = await ratchet(workspace({ util: all(99) }, { 'packages/util': all(99) }), POLICY);
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /The policy coverage-policy\.json could not be read/);
  });

  it('ignores comment keys beside target and exemptions', async () => {
    const root = withPolicy({ util: all(99) }, { 'packages/util': all(99) }, { '//': ['why the target'], ...policy() });
    assert.equal((await ratchet(root, POLICY)).code, 0);
  });
});

// The baseline above is the change's own file, so a pull request could lower
// it, or delete a project's entry, and every check stayed green. The floor is
// a copy the pull request cannot touch.
describe('coverage-ratchet: the floor from a file', () => {
  const withFloor = (baseline: unknown, summaries: Record<string, object>, floor: unknown) => workspace(baseline, summaries, { 'floor.json': floor });
  const FLOOR = { FLOOR: 'floor.json' };

  it("holds a branch that lowered its own baseline to the floor's numbers", async () => {
    assert.equal((await ratchet(workspace({ util: all(60) }, { 'packages/util': all(75) }))).code, 0);

    const r = await ratchet(withFloor({ util: all(60) }, { 'packages/util': all(75) }, { util: all(80) }), FLOOR);
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /util: the baseline file is below the floor \(lines 60 < 80/);
    assert.match(r.errors.join('\n'), /util: lines fell from 80 to 75/);
  });

  it("holds a branch that deleted a project's entry to the floor's, delete-tests guard included", async () => {
    assert.equal((await ratchet(workspace({}))).code, 0);

    const r = await ratchet(withFloor({}, {}, { util: all(80) }), FLOOR);
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /util: the baseline file has no entry for it, and the floor has/);
    assert.match(r.errors.join('\n'), /util: no coverage summary/);
  });

  it("passes a branch that keeps the floor's coverage, and says nothing about the floor", async () => {
    const r = await ratchet(withFloor({ util: all(80) }, { 'packages/util': all(80) }, { util: all(80) }), FLOOR);
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /below the floor|only rises/);
  });

  it('keeps a number of its own that is above the floor, so the stricter one applies', async () => {
    const r = await ratchet(withFloor({ util: all(85) }, { 'packages/util': all(84) }, { util: all(80) }), FLOOR);
    assert.equal(r.code, 1);
    assert.deepEqual(r.errors, ['util: lines fell from 85 to 84', 'util: statements fell from 85 to 84', 'util: branches fell from 85 to 84', 'util: functions fell from 85 to 84']);
  });

  it('lets in a project the floor has never seen', async () => {
    const root = withFloor({ util: all(80) }, { 'packages/util': all(80), 'packages/newlib': all(50) }, { util: all(80) });
    assert.equal((await ratchet(root, FLOOR)).code, 0);
  });

  // A change to the baseline file alone affects no project, so no project is
  // measured; the floor must still catch it.
  it('fails a lowered baseline when no project was measured at all', async () => {
    const root = withFloor({ util: all(80), web: { ...all(70), branches: 60 } }, {}, { util: all(80), web: all(70) });
    const r = await ratchet(root, { ...FLOOR, PROJECTS: '' });
    assert.equal(r.code, 1);
    assert.deepEqual(r.errors, ['web: the baseline file is below the floor (branches 60 < 70)']);
    assert.match(r.out, /a reviewer has to agree with/);
  });

  it('passes a baseline at or above the floor for every project, new projects too, when none was measured', async () => {
    const root = withFloor({ util: { ...all(80), lines: 81 }, web: all(70), newlib: all(10) }, {}, { util: all(80), web: all(70) });
    assert.equal((await ratchet(root, { ...FLOOR, PROJECTS: '' })).code, 0);
  });

  it('keeps a policy exemption valid for a project only the floor still lists', async () => {
    const exempt = { target: 95, exemptions: { web: { metrics: ['lines'], reason: 'admin screens' } } };
    const root = workspace({ util: all(99) }, { 'packages/util': all(99) }, { 'coverage-policy.json': exempt, 'floor.json': { util: all(99), web: all(80) } });
    const without = await ratchet(root, { POLICY: 'coverage-policy.json', PROJECTS: 'util' });
    assert.match(without.errors.join('\n'), /exempts "web"/);
    // With the floor, web is known again; its missing entry is what fails.
    const r = await ratchet(root, { POLICY: 'coverage-policy.json', PROJECTS: 'util', ...FLOOR });
    assert.deepEqual(r.errors, ['web: the baseline file has no entry for it, and the floor has']);
  });

  for (const [why, content, message] of [
    ['a file that does not exist', null, /could not be read/],
    ['a file that is not JSON', '{ nope', /is not JSON/],
    ['a project whose metric is not a number', { util: { ...all(80), lines: 'high' } }, /util\.lines must be a number/],
    ['a list instead of projects', [1, 2], /must map each project to its four metrics/],
  ] as const) {
    it(`fails when the floor is ${why}, rather than checking without it`, async () => {
      const root = content === null ? workspace({ util: all(80) }, { 'packages/util': all(80) }) : withFloor({ util: all(80) }, { 'packages/util': all(80) }, content);
      const r = await ratchet(root, FLOOR);
      assert.equal(r.code, 1);
      assert.match(r.errors.join('\n'), message);
    });
  }

  it('is for check mode only, and only one kind of floor at a time', async () => {
    const root = withFloor({ util: all(80) }, { 'packages/util': all(80) }, { util: all(80) });
    assert.match((await ratchet(root, { ...FLOOR, MODE: 'ratchet' })).errors.join('\n'), /A floor is for check mode/);
    assert.match((await ratchet(root, { MODE: 'ratchet', FLOOR_FROM_DEFAULT_BRANCH: 'true' })).errors.join('\n'), /A floor is for check mode/);
    assert.match((await ratchet(root, { ...FLOOR, FLOOR_FROM_DEFAULT_BRANCH: 'true' })).errors.join('\n'), /not both/);
  });
});

const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
};

/** Runs git in `cwd` with no user or system config, and returns its output. */
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...GIT_ENV, HOME: cwd } }).trim();
}

// A percentage falls when well-tested code is deleted or moved, though no line
// lost its test. An entry's `uncovered` counts tell the two apart.
describe('coverage-ratchet: removed covered code', () => {
  const withCounts = (pct: number, count: number) => ({ ...all(pct), uncovered: all(count) });

  it('forgives a drop when a fully covered file is deleted, with a notice, and ratchet writes the lower numbers', async () => {
    // 900 of 1,000 covered; a fully covered 200-item file goes: 700 of 800.
    const summaries = { 'packages/util': allCounted(700, 800) };
    const summary = path.join(scratchDir('ratchet-summary-'), 'summary.md');
    const check = await ratchet(workspace({ util: withCounts(90, 100) }, summaries), { GITHUB_STEP_SUMMARY: summary });
    assert.equal(check.code, 0, check.out);
    assert.match(check.out, /::notice::util: lines fell from 90 to 87\.5, but no line lost its test \(uncovered 100 → 100\): covered code was removed or moved\./);
    assert.match(check.out, /::notice::util: branches fell from 90 to 87\.5, but no branch lost its test/);
    assert.equal(check.out.match(/::notice::/g)!.length, 4);
    assert.match(readFileSync(summary, 'utf8'), /\| util \| 90 -> 87\.5 ↓ forgiven \|/);

    const root = workspace({ util: withCounts(90, 100) }, summaries);
    const r = await ratchet(root, { MODE: 'ratchet' });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(baselineOf(root), { util: withCounts(87.5, 100) });
    assert.match(r.output, /^changed=true$/m);
  });

  it('forgives a drop when covered and uncovered code both go', async () => {
    const root = workspace({ util: withCounts(90, 100) }, { 'packages/util': allCounted(650, 740) });
    const r = await ratchet(root, { MODE: 'ratchet' });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(baselineOf(root).util.uncovered, all(90));
  });

  it('fails a drop where tests were deleted, because the uncovered count rose', async () => {
    const root = workspace({ util: withCounts(90, 100) }, { 'packages/util': allCounted(800, 1000) });
    const before = rawBaseline(root);
    const r = await ratchet(root, { MODE: 'ratchet' });
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /util: lines fell from 90 to 80 \(uncovered 100 → 200\)/);
    assert.equal(rawBaseline(root), before);
  });

  // The edge of the rule: as many uncovered as stored is forgiven, one more is not.
  it('fails a removal that also lost a single test', async () => {
    const r = await ratchet(workspace({ util: withCounts(90, 100) }, { 'packages/util': allCounted(699, 800) }));
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /util: lines fell from 90 to 87\.37 \(uncovered 100 → 101\)/);
    assert.doesNotMatch(r.out, /::notice::/);
  });

  it('keeps the plain rule for an entry without counts', async () => {
    const r = await ratchet(workspace({ util: all(90) }, { 'packages/util': allCounted(700, 800) }));
    assert.equal(r.code, 1);
    assert.equal(r.errors.length, 4);
    assert.equal(r.errors[0], 'util: lines fell from 90 to 87.5');
    assert.doesNotMatch(r.out, /::notice::/);
  });

  it('forgives only the metrics whose counts the entry holds', async () => {
    const root = workspace({ util: { ...all(90), uncovered: { lines: 100 } } }, { 'packages/util': allCounted(700, 800) });
    const r = await ratchet(root);
    assert.equal(r.code, 1);
    assert.deepEqual(r.errors.map((e) => e.split(' fell')[0]), ['util: statements', 'util: branches', 'util: functions']);
    assert.match(r.out, /::notice::util: lines fell/);
  });

  it('forgives nothing when the summary has no counts', async () => {
    const r = await ratchet(workspace({ util: withCounts(90, 100) }, { 'packages/util': all(87.5) }));
    assert.equal(r.code, 1);
    assert.equal(r.errors[0], 'util: lines fell from 90 to 87.5');
  });

  it('still holds a forgiven metric to the policy target', async () => {
    const root = workspace({ util: withCounts(96, 40) }, { 'packages/util': allCounted(860, 900) }, { 'coverage-policy.json': { target: 96 } });
    const r = await ratchet(root, { POLICY: 'coverage-policy.json' });
    assert.equal(r.code, 1);
    assert.match(r.out, /::notice::util: lines fell from 96 to 95\.55/);
    assert.match(r.errors.join('\n'), /util: lines is 95\.55, below the 96% target/);
  });

  describe('at the tolerance', () => {
    it('treats a dip of exactly the tolerance as noise: no notice, and nothing written, though counts rose', async () => {
      const root = workspace({ util: withCounts(80, 200) }, { 'packages/util': allCounted(797, 1000) });
      const before = rawBaseline(root);
      const r = await ratchet(root, { MODE: 'ratchet' });
      assert.equal(r.code, 0, r.out);
      assert.doesNotMatch(r.out, /::notice::/);
      assert.equal(rawBaseline(root), before);
    });

    it('fails a drop just past it when the uncovered count rose', async () => {
      const r = await ratchet(workspace({ util: withCounts(80, 2000) }, { 'packages/util': allCounted(7969, 10000) }));
      assert.equal(r.code, 1);
      assert.match(r.errors.join('\n'), /util: lines fell from 80 to 79\.69 \(uncovered 2000 → 2031\)/);
    });

    it('forgives a drop just past it when the uncovered count did not rise', async () => {
      const r = await ratchet(workspace({ util: withCounts(80, 2000) }, { 'packages/util': allCounted(7847, 9847) }));
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /::notice::util: lines fell from 80 to 79\.68, but no line lost its test \(uncovered 2000 → 2000\)/);
    });
  });

  describe('writing the counts', () => {
    it('writes the counts of a legacy file once, then nothing while nothing changes', async () => {
      const root = workspace({ util: all(90), web: all(0) }, { 'packages/util': allCounted(900, 1000) });
      const first = await ratchet(root, { MODE: 'ratchet' });
      assert.equal(first.code, 0, first.out);
      assert.match(first.out, /Wrote the uncovered counts of every project measured to coverage-baseline\.json; no percentage changed\./);
      assert.match(first.output, /^changed=true$/m);
      // web, never tested and not measured, is left as it was.
      assert.deepEqual(baselineOf(root), { util: withCounts(90, 100), web: all(0) });

      const written = rawBaseline(root);
      const second = await ratchet(root, { MODE: 'ratchet' });
      assert.equal(second.code, 0, second.out);
      assert.match(second.out, /No baseline changes\./);
      assert.match(second.output, /^changed=false$/m);
      assert.equal(rawBaseline(root), written);
    });

    it('does not rewrite the file for counts that drifted while no percentage changed', async () => {
      const root = workspace({ util: withCounts(90, 100) }, { 'packages/util': allCounted(1800, 2000) });
      const before = rawBaseline(root);
      assert.equal((await ratchet(root, { MODE: 'ratchet' })).code, 0);
      assert.equal(rawBaseline(root), before);
    });

    it('refreshes the counts of every project measured whenever it writes', async () => {
      const root = workspace(
        { util: withCounts(90, 100), web: withCounts(50, 50), ui: withCounts(70, 3) },
        { 'packages/util': allCounted(1800, 2000), 'apps/web': allCounted(60, 100) },
      );
      assert.equal((await ratchet(root, { MODE: 'ratchet', PROJECTS: 'util web' })).code, 0);
      assert.deepEqual(baselineOf(root), { util: withCounts(90, 200), web: withCounts(60, 40), ui: withCounts(70, 3) });
    });

    it('writes no counts from a summary that has none, and so asks for no write', async () => {
      const root = workspace({ util: all(90) }, { 'packages/util': all(90) });
      const before = rawBaseline(root);
      assert.equal((await ratchet(root, { MODE: 'ratchet' })).code, 0);
      assert.equal(rawBaseline(root), before);
    });

    it('gives a new project its counts with its first entry', async () => {
      const root = workspace({}, { 'packages/newlib': allCounted(30, 40) });
      assert.equal((await ratchet(root, { MODE: 'ratchet' })).code, 0);
      assert.deepEqual(baselineOf(root), { newlib: withCounts(75, 10) });
    });
  });

  describe('with a floor', () => {
    const withFloor = (baseline: unknown, summaries: Record<string, object>, floor: unknown) => workspace(baseline, summaries, { 'floor.json': floor });
    const FLOOR = { FLOOR: 'floor.json' };
    const BELOW = 'util: the baseline file is below the floor (lines 85 < 90, statements 85 < 90, branches 85 < 90, functions 85 < 90)';

    it("uses the floor's counts where the floor raised the number", async () => {
      // The branch lowered its own copy; only that is the failure, the drop is forgiven by the floor's count.
      const forgiven = await ratchet(withFloor({ util: withCounts(85, 50) }, { 'packages/util': allCounted(700, 800) }, { util: withCounts(90, 100) }), FLOOR);
      assert.deepEqual(forgiven.errors, [BELOW]);
      assert.match(forgiven.out, /::notice::util: lines fell from 90 to 87\.5, but no line lost its test \(uncovered 100 → 100\)/);

      const strict = await ratchet(withFloor({ util: withCounts(85, 500) }, { 'packages/util': allCounted(700, 800) }, { util: withCounts(90, 80) }), FLOOR);
      assert.equal(strict.errors[0], BELOW);
      assert.equal(strict.errors[1], 'util: lines fell from 90 to 87.5 (uncovered 80 → 100)');
    });

    it("uses the floor's counts for a project only the floor lists", async () => {
      const r = await ratchet(withFloor({}, { 'packages/util': allCounted(700, 800) }, { util: withCounts(90, 100) }), FLOOR);
      assert.deepEqual(r.errors, ['util: the baseline file has no entry for it, and the floor has']);
      assert.match(r.out, /::notice::util: lines fell from 90 to 87\.5/);
    });

    it('forgives a removal on a branch whose counts match the floor', async () => {
      const r = await ratchet(withFloor({ util: withCounts(90, 100) }, { 'packages/util': allCounted(700, 800) }, { util: withCounts(90, 100) }), FLOOR);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out.match(/::notice::/g)!.length, 4);
    });

    // A count is as editable as a percentage, and the whole-file check compares only percentages.
    it('never uses a count of the branch above the floor’s', async () => {
      const r = await ratchet(withFloor({ util: withCounts(90, 500) }, { 'packages/util': allCounted(600, 800) }, { util: withCounts(90, 100) }), FLOOR);
      assert.equal(r.code, 1);
      assert.equal(r.errors[0], 'util: lines fell from 90 to 75 (uncovered 100 → 200)');
    });

    it('forgives nothing with a count the floor lacks', async () => {
      const r = await ratchet(withFloor({ util: withCounts(90, 100) }, { 'packages/util': allCounted(700, 800) }, { util: all(90) }), FLOOR);
      assert.equal(r.code, 1);
      assert.equal(r.errors[0], 'util: lines fell from 90 to 87.5');
    });

    it('takes a count of the branch below the floor’s, the stricter one', async () => {
      const r = await ratchet(withFloor({ util: withCounts(90, 99) }, { 'packages/util': allCounted(700, 800) }, { util: withCounts(90, 100) }), FLOOR);
      assert.equal(r.code, 1);
      assert.equal(r.errors[0], 'util: lines fell from 90 to 87.5 (uncovered 99 → 100)');
    });
  });

  // A real refactor: a tooling project deleted a fully tested script it no longer needed.
  describe("a real refactor's numbers", () => {
    const before = {
      ...{ lines: 58.94, statements: 59.63, branches: 63.94, functions: 64.44 },
      uncovered: { lines: 1609, statements: 1839, branches: 922, functions: 251 },
    };
    const after = { lines: counted(2179, 3779), statements: counted(2569, 4395), branches: counted(1541, 2457), functions: counted(438, 689) };

    it('match what Istanbul reports for those counts', () => {
      assert.deepEqual([counted(2310, 3919).pct, counted(2717, 4556).pct, counted(1635, 2557).pct, counted(455, 706).pct], [58.94, 59.63, 63.94, 64.44]);
      assert.deepEqual([after.lines.pct, after.statements.pct, after.branches.pct, after.functions.pct], [57.66, 58.45, 62.71, 63.57]);
    });

    it('failed every metric without counts', async () => {
      const { uncovered, ...legacy } = before;
      const r = await ratchet(workspace({ scripts: legacy }, { scripts: after }));
      assert.equal(r.code, 1);
      assert.deepEqual(r.errors, [
        'scripts: lines fell from 58.94 to 57.66',
        'scripts: statements fell from 59.63 to 58.45',
        'scripts: branches fell from 63.94 to 62.71',
        'scripts: functions fell from 64.44 to 63.57',
      ]);
    });

    it('passes with counts, and ratchet records what is there', async () => {
      const check = await ratchet(workspace({ scripts: before }, { scripts: after }));
      assert.equal(check.code, 0, check.out);
      assert.match(check.out, /scripts: lines fell from 58\.94 to 57\.66, but no line lost its test \(uncovered 1609 → 1600\)/);
      assert.match(check.out, /scripts: functions fell from 64\.44 to 63\.57, but no function lost its test \(uncovered 251 → 251\)/);

      const root = workspace({ scripts: before }, { scripts: after });
      assert.equal((await ratchet(root, { MODE: 'ratchet' })).code, 0);
      assert.deepEqual(baselineOf(root), {
        scripts: {
          ...{ lines: 57.66, statements: 58.45, branches: 62.71, functions: 63.57 },
          uncovered: { lines: 1600, statements: 1826, branches: 916, functions: 251 },
        },
      });
    });
  });

  for (const [why, uncovered, message] of [
    ['not a map', [1], /util\.uncovered must map metrics to counts/],
    ['a negative count', { lines: -1 }, /util\.uncovered\.lines must be a whole number, 0 or more/],
    ['a fraction', { lines: 1.5 }, /util\.uncovered\.lines must be a whole number/],
    ['a count as text', { lines: '3' }, /util\.uncovered\.lines must be a whole number/],
    ['an unknown metric', { lnes: 3 }, /util\.uncovered names "lnes", which is not one of/],
  ] as const) {
    it(`refuses an entry whose uncovered is ${why}`, async () => {
      const r = await ratchet(workspace({ util: { ...all(90), uncovered } }, { 'packages/util': all(90) }));
      assert.equal(r.code, 1);
      assert.match(r.errors.join('\n'), message);
    });
  }

  it('refuses a floor whose uncovered is not counts', async () => {
    const root = workspace({ util: all(90) }, { 'packages/util': all(90) }, { 'floor.json': { util: { ...all(90), uncovered: { lines: -2 } } } });
    assert.match((await ratchet(root, { FLOOR: 'floor.json' })).errors.join('\n'), /The floor floor\.json: util\.uncovered\.lines must be a whole number/);
  });

  it('forgives as a process, through the action step', () => {
    const r = runStep(findStep(action, 'Compare coverage with the baseline'), {
      cwd: workspace({ util: withCounts(90, 100) }, { 'packages/util': allCounted(700, 800) }),
      env: { GITHUB_ACTION_PATH: ACTION_PATH, MODE: 'check', PROJECTS: 'all', TOLERANCE: '0.3' },
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^::notice::util: lines fell from 90 to 87\.5, but no line lost its test \(uncovered 100 → 100\)/m);
  });
});

describe('coverage-ratchet: the floor from the default branch', () => {
  const FORK = 'f'.repeat(40);

  type Routes = Record<string, [status: number, body: unknown]>;

  /**
   * A GitHub API stand-in on a local port. `routes` maps a request path (with
   * its query) to [status, body]; every request is recorded with its headers.
   */
  async function api(routes: Routes) {
    const requests: { url: string | undefined; headers: IncomingHttpHeaders }[] = [];
    const server = createServer((req, res) => {
      requests.push({ url: req.url, headers: req.headers });
      const [status, body] = routes[req.url!] ?? [404, { message: 'Not Found' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  /** A workspace that is a git repository with one commit; returns it and HEAD. */
  function repoWorkspace(baseline: unknown, summaries?: Record<string, object>) {
    const root = workspace(baseline, summaries);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'start');
    return { root, head: git(root, 'rev-parse', 'HEAD') };
  }

  const env = (server: { url: string }, extra: NodeJS.ProcessEnv = {}) => ({
    FLOOR_FROM_DEFAULT_BRANCH: 'true',
    GITHUB_API_URL: server.url,
    GITHUB_REPOSITORY: 'example/app',
    DEFAULT_BRANCH: 'main',
    API_TOKEN: 'test-token',
    ...extra,
  });

  it('reads the baseline as of the commit HEAD left the default branch, and holds the change to it', async () => {
    const { root, head } = repoWorkspace({ util: all(60) }, { 'packages/util': all(75) });
    const server = await api({
      [`/repos/example/app/compare/main...${head}?per_page=1`]: [200, { merge_base_commit: { sha: FORK } }],
      [`/repos/example/app/contents/coverage-baseline.json?ref=${FORK}`]: [200, { util: all(80) }],
    });
    try {
      const r = await ratchet(root, env(server));
      assert.equal(r.code, 1);
      assert.match(r.out, new RegExp(`Floor: coverage-baseline\\.json at ${FORK}, where this run left main\\.`));
      assert.match(r.errors.join('\n'), /util: the baseline file is below the floor \(lines 60 < 80/);
      assert.equal(server.requests[0].headers.authorization, 'Bearer test-token');
      assert.equal(server.requests[1].headers.accept, 'application/vnd.github.raw+json');
    } finally {
      await server.close();
    }
  });

  it('asks GitHub for the default branch when the event does not name it', async () => {
    const { root, head } = repoWorkspace({ util: all(80) }, { 'packages/util': all(80) });
    const server = await api({
      '/repos/example/app': [200, { default_branch: 'trunk' }],
      [`/repos/example/app/compare/trunk...${head}?per_page=1`]: [200, { merge_base_commit: { sha: FORK } }],
      [`/repos/example/app/contents/coverage-baseline.json?ref=${FORK}`]: [200, { util: all(80) }],
    });
    try {
      const r = await ratchet(root, env(server, { DEFAULT_BRANCH: '' }));
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(server.requests.map((q) => q.url!.split('?')[0]), [
        '/repos/example/app',
        `/repos/example/app/compare/trunk...${head}`,
        '/repos/example/app/contents/coverage-baseline.json',
      ]);
    } finally {
      await server.close();
    }
  });

  it("names the baseline by its path in the repository when the workspace is a subdirectory", async () => {
    const { root, head } = repoWorkspace({});
    const sub = path.join(root, 'app');
    mkdirSync(path.join(sub, 'coverage', 'util'), { recursive: true });
    writeFileSync(path.join(sub, 'coverage-baseline.json'), JSON.stringify({ util: all(80) }));
    writeFileSync(path.join(sub, 'coverage', 'util', 'coverage-summary.json'), JSON.stringify({ total: { lines: { pct: 80 } } }));
    const server = await api({
      [`/repos/example/app/compare/main...${head}?per_page=1`]: [200, { merge_base_commit: { sha: FORK } }],
      [`/repos/example/app/contents/app/coverage-baseline.json?ref=${FORK}`]: [200, { util: all(80) }],
    });
    try {
      const r = await ratchet(sub, env(server));
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /Floor: app\/coverage-baseline\.json/);
    } finally {
      await server.close();
    }
  });

  // The change that adds the baseline: the default branch has none to hold it to.
  it('warns and applies no floor when the default branch had no baseline there', async () => {
    const { root, head } = repoWorkspace({ util: all(60) }, { 'packages/util': all(60) });
    const server = await api({
      [`/repos/example/app/compare/main...${head}?per_page=1`]: [200, { merge_base_commit: { sha: FORK } }],
    });
    try {
      const r = await ratchet(root, env(server));
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, new RegExp(`::warning::main had no coverage-baseline\\.json at ${FORK}`));
    } finally {
      await server.close();
    }
  });

  const failing: [why: string, routes: (head: string) => Routes, message: RegExp][] = [
    ['the comparison fails', () => ({}), /could not compare .* with main: HTTP 404/],
    ['GitHub names no fork commit', (head) => ({ [`/repos/example/app/compare/main...${head}?per_page=1`]: [200, { merge_base_commit: null }] }), /did not name the commit/],
    [
      'the file cannot be fetched',
      (head) => ({
        [`/repos/example/app/compare/main...${head}?per_page=1`]: [200, { merge_base_commit: { sha: FORK } }],
        [`/repos/example/app/contents/coverage-baseline.json?ref=${FORK}`]: [500, { message: 'boom' }],
      }),
      /did not return coverage-baseline\.json .*HTTP 500/,
    ],
    [
      'the file is not a baseline',
      (head) => ({
        [`/repos/example/app/compare/main...${head}?per_page=1`]: [200, { merge_base_commit: { sha: FORK } }],
        [`/repos/example/app/contents/coverage-baseline.json?ref=${FORK}`]: [200, { util: { lines: 'x' } }],
      }),
      /util\.lines must be a number/,
    ],
  ];
  for (const [why, routes, message] of failing) {
    it(`fails when ${why}, rather than checking without the floor`, async () => {
      const { root, head } = repoWorkspace({ util: all(80) }, { 'packages/util': all(80) });
      const server = await api(routes(head));
      try {
        const r = await ratchet(root, env(server));
        assert.equal(r.code, 1);
        assert.match(r.errors.join('\n'), message);
      } finally {
        await server.close();
      }
    });
  }

  it('fails without a token', async () => {
    const { root } = repoWorkspace({ util: all(80) }, { 'packages/util': all(80) });
    const r = await ratchet(root, { FLOOR_FROM_DEFAULT_BRANCH: 'true', GITHUB_REPOSITORY: 'example/app', API_TOKEN: '' });
    assert.equal(r.code, 1);
    assert.match(r.errors.join('\n'), /needs github-token/);
  });

  it('passes the token to the script only when it reads the floor', () => {
    const step = findStep(action, 'Compare coverage with the baseline');
    assert.equal(step.env.API_TOKEN, "${{ inputs.floor-from-default-branch == 'true' && inputs.github-token || '' }}");
  });
});

describe('coverage-ratchet: the action runs the script', () => {
  const step = findStep(action, 'Compare coverage with the baseline');

  it('from its own directory, with every input passed through the environment', () => {
    assert.equal(step.run.trim(), 'node "${GITHUB_ACTION_PATH}/coverage-ratchet.ts"');
    for (const input of Object.keys(action.inputs).filter((name) => !['commit-message', 'github-token'].includes(name))) {
      assert.ok(Object.values(step.env).some((value) => value.includes(`inputs.${input}`)), `${input} reaches the script`);
    }
  });

  it('passes a run that holds its coverage and fails one that does not, as a process', () => {
    const run = (summaries: Record<string, object>) =>
      runStep(step, {
        cwd: workspace({ util: all(80) }, summaries),
        env: { GITHUB_ACTION_PATH: ACTION_PATH, MODE: 'check', PROJECTS: 'all', TOLERANCE: '0.3' },
      });
    const held = run({ 'packages/util': all(80) });
    assert.equal(held.code, 0, held.out);
    assert.match(held.output, /^changed=false$/m);
    const fell = run({ 'packages/util': { ...all(80), lines: 50 } });
    assert.equal(fell.code, 1);
    assert.match(fell.out, /::error::util: lines fell from 80 to 50/);
  });

  // A parse error quotes the start of the file, newline and all.
  it('escapes a newline in what it prints, so no line of a file can start a workflow command', () => {
    const root = workspace('x\n::warning::injected');
    const r = spawnSync('node', [SCRIPT], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, MODE: 'check' } });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^::error::The baseline file coverage-baseline\.json is not JSON: .*x%0A::warnin/m);
    assert.doesNotMatch(r.stdout, /^::warnin/m);
  });
});

describe('coverage-ratchet: Commit and push the baseline', () => {
  const step = findStep(action, 'Commit and push the baseline');

  /**
   * A bare `origin` with main holding a baseline, and a clone whose baseline
   * the ratchet just raised. Returns the clone, origin, and main's commit.
   */
  function setUp({ reject = 0 } = {}) {
    const root = scratchDir('ratchet-push-');
    const origin = path.join(root, 'origin.git');
    const clone = path.join(root, 'clone');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'clone', '-q', origin, clone);
    git(clone, 'checkout', '-q', '-b', 'main');
    writeFileSync(path.join(clone, 'coverage-baseline.json'), `${JSON.stringify({ util: all(80) }, null, 2)}\n`);
    writeFileSync(path.join(clone, 'README'), 'app\n');
    git(clone, 'add', '.');
    git(clone, 'commit', '-q', '-m', 'start');
    git(clone, 'push', '-q', 'origin', 'main');
    const sha = git(clone, 'rev-parse', 'HEAD');
    // The ratchet's result, and an unrelated change the job left behind.
    writeFileSync(path.join(clone, 'coverage-baseline.json'), `${JSON.stringify({ util: all(85) }, null, 2)}\n`);
    writeFileSync(path.join(clone, 'README'), 'changed by a build\n');
    if (reject > 0) {
      // A rule that refuses the first `reject` pushes, as a protected branch would.
      const log = path.join(root, 'pushes');
      const hook = path.join(origin, 'hooks', 'pre-receive');
      writeFileSync(hook, `#!/bin/sh\necho x >> "${log}"\n[ "$(wc -l < "${log}")" -gt ${reject} ] || { echo "protected branch" >&2; exit 1; }\n`);
      chmodSync(hook, 0o755);
    }
    return { root, origin, clone, sha };
  }

  function push(clone: string, sha: string, env: NodeJS.ProcessEnv = {}) {
    return runStep(step, {
      cwd: clone,
      fakes: { sleep: INSTANT_SLEEP },
      // No author in the environment: the step names its own.
      env: {
        GIT_CONFIG_NOSYSTEM: '1',
        BASELINE: 'coverage-baseline.json',
        CHANGED: 'true',
        COMMIT_MESSAGE: 'chore: ratchet coverage baseline',
        DEFAULT_BRANCH: 'main',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: sha,
        ...env,
      },
    });
  }

  const pushes = (root: string) => readFileSync(path.join(root, 'pushes'), 'utf8').trim().split('\n').length;

  it('commits only the baseline and pushes it to the default branch', () => {
    const { origin, clone, sha } = setUp();
    const r = push(clone, sha);
    assert.equal(r.code, 0, r.out);
    assert.match(r.output, /^pushed=true$/m);
    assert.equal(git(origin, 'log', '-1', '--format=%s', 'main'), 'chore: ratchet coverage baseline');
    assert.equal(git(origin, 'rev-parse', 'main^'), sha);
    assert.equal(git(origin, 'show', '--format=', '--name-only', 'main'), 'coverage-baseline.json');
    assert.equal(git(origin, 'log', '-1', '--format=%an', 'main'), 'github-actions[bot]');
  });

  it('pushes nothing when the ratchet changed nothing', () => {
    const { origin, clone, sha } = setUp();
    const r = push(clone, sha, { CHANGED: 'false' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /No baseline changes\./);
    assert.match(r.output, /^pushed=false$/m);
    assert.equal(git(origin, 'rev-parse', 'main'), sha);
  });

  it('refuses a run on another branch', () => {
    const { origin, clone, sha } = setUp();
    const r = push(clone, sha, { GITHUB_REF: 'refs/heads/feature' });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error::Refusing to push a baseline from refs\/heads\/feature/);
    assert.equal(git(origin, 'rev-parse', 'main'), sha);
  });

  // A dispatch on the default branch whose checkout is another commit would
  // push that commit's history along with the baseline.
  it('refuses when HEAD is not the commit the run was started for', () => {
    const { origin, clone, sha } = setUp();
    const r = push(clone, 'a'.repeat(40));
    assert.equal(r.code, 1);
    assert.match(r.out, /only a run on main's own commit may write to main/);
    assert.equal(git(origin, 'rev-parse', 'main'), sha);
  });

  it('stops quietly when the default branch moved while the run measured it', () => {
    const { root, origin, clone, sha } = setUp();
    const other = path.join(root, 'other');
    git(root, 'clone', '-q', origin, other);
    git(other, 'commit', '-q', '--allow-empty', '-m', 'a newer merge');
    git(other, 'push', '-q', 'origin', 'main');
    const newer = git(other, 'rev-parse', 'HEAD');

    const r = push(clone, sha);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /::notice::main moved past/);
    assert.match(r.output, /^pushed=false$/m);
    assert.equal(git(origin, 'rev-parse', 'main'), newer);
  });

  it('retries a refused push while the default branch is unchanged, then fails naming the bypass', () => {
    const { root, origin, clone, sha } = setUp({ reject: 99 });
    const r = push(clone, sha);
    assert.equal(r.code, 1);
    assert.equal(pushes(root), 3);
    assert.match(r.out, /::error::Could not push the raised baseline after 3 attempts\. If main is protected, let GitHub Actions bypass/);
    assert.equal(git(origin, 'rev-parse', 'main'), sha);
  });

  it('pushes on a later attempt when the refusal passes', () => {
    const { root, origin, clone, sha } = setUp({ reject: 1 });
    const r = push(clone, sha);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Pushed on attempt 2\./);
    assert.equal(pushes(root), 2);
    assert.equal(git(origin, 'rev-parse', 'main^'), sha);
  });

  it('learns the default branch from origin when the input is empty', () => {
    const { origin, clone, sha } = setUp();
    const r = push(clone, sha, { DEFAULT_BRANCH: '' });
    assert.equal(r.code, 0, r.out);
    assert.equal(git(origin, 'rev-parse', 'main^'), sha);
  });

  it('runs only when push is true', () => {
    assert.equal(step.if, "inputs.push == 'true'");
    assert.equal(step.env.CHANGED, '${{ steps.compare.outputs.changed }}');
  });
});

describe('coverage-ratchet.yml: the reusable post-merge job', () => {
  const job = workflow.jobs.ratchet;
  const step = (name: string) => job.steps.find((s) => s.name === name)!;

  it('asks for contents: write on its one job, and read elsewhere', () => {
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.deepEqual(job.permissions, { contents: 'write' });
    assert.equal(job['timeout-minutes'], '${{ inputs.timeout-minutes }}');
    // PyYAML reads the key `on` as the boolean true; yq keeps it.
    const on = workflow.on ?? workflow.true;
    assert.equal(on.workflow_call.inputs['coverage-command'].required, true);
  });

  it('pins every action by commit SHA, this repository\'s own included', () => {
    for (const s of job.steps.filter((s) => s.uses)) assert.match(s.uses, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, s.uses);
  });

  // An input spliced into a script is code the shell runs; through `env:` it
  // is only a value.
  it('splices no expression into a script', () => {
    for (const s of job.steps.filter((s) => s.run)) assert.doesNotMatch(s.run, /\$\{\{/, s.name);
  });

  it('raises and pushes with the action, on the branch the guard confirmed', () => {
    const ratchetStep = step('Raise the baseline and push it');
    assert.match(ratchetStep.uses, /^monkilabs\/\.github\/actions\/coverage-ratchet@/);
    assert.equal(ratchetStep.with.mode, 'ratchet');
    assert.equal(ratchetStep.with.push, 'true');
    assert.equal(ratchetStep.with['default-branch'], '${{ steps.branch.outputs.default-branch }}');
    for (const input of ['baseline', 'coverage-dir', 'policy', 'tolerance', 'commit-message']) {
      assert.equal(ratchetStep.with[input], `\${{ inputs.${input} }}`);
    }
  });

  it('runs the steps in order: checkout, guard, setup, coverage, ratchet, cache', () => {
    assert.deepEqual(job.steps.map((s) => s.name), [
      'Checkout',
      'Refuse to run off the default branch',
      'Set up the Nx workspace',
      "Add the caller's environment",
      'Run the coverage command',
      'Raise the baseline and push it',
      'Save the Nx cache',
    ]);
    assert.equal(step('Checkout').with['persist-credentials'], undefined, 'the push needs the token in .git/config');
  });

  describe('Refuse to run off the default branch', () => {
    const guard = findJobStep(workflow, 'ratchet', 'Refuse to run off the default branch');

    it('passes on the default branch and names it', () => {
      const r = runStep(guard, { env: { DEFAULT_BRANCH: 'main', GITHUB_REF: 'refs/heads/main' } });
      assert.equal(r.code, 0, r.out);
      assert.match(r.output, /^default-branch=main$/m);
    });

    it('fails on any other ref, before the coverage run', () => {
      const r = runStep(guard, { env: { DEFAULT_BRANCH: 'main', GITHUB_REF: 'refs/heads/feature' } });
      assert.equal(r.code, 1);
      assert.match(r.out, /::error::This workflow raises and pushes main's coverage baseline, and this run is on refs\/heads\/feature/);
    });

    it('learns the default branch from origin when the event does not name it', () => {
      const root = scratchDir('ratchet-guard-');
      const origin = path.join(root, 'origin.git');
      git(root, 'init', '-q', '--bare', '-b', 'trunk', origin);
      const clone = path.join(root, 'clone');
      git(root, 'clone', '-q', origin, clone);
      git(clone, 'checkout', '-q', '-b', 'trunk');
      git(clone, 'commit', '-q', '--allow-empty', '-m', 'start');
      git(clone, 'push', '-q', 'origin', 'trunk');
      const r = runStep(guard, { cwd: clone, env: { DEFAULT_BRANCH: '', GITHUB_REF: 'refs/heads/trunk' } });
      assert.equal(r.code, 0, r.out);
      assert.match(r.output, /^default-branch=trunk$/m);
    });
  });

  describe('Run the coverage command', () => {
    const run = findJobStep(workflow, 'ratchet', 'Run the coverage command');

    it("runs the caller's command, and fails when it fails", () => {
      const root = scratchDir('ratchet-command-');
      const ok = runStep(run, { cwd: root, env: { COVERAGE_COMMAND: 'mkdir -p coverage/web && echo measured > coverage/web/marker' } });
      assert.equal(ok.code, 0, ok.out);
      assert.equal(readFileSync(path.join(root, 'coverage/web/marker'), 'utf8'), 'measured\n');
      assert.equal(runStep(run, { cwd: root, env: { COVERAGE_COMMAND: 'echo tests failed; false' } }).code, 1);
    });

    it('refuses an empty command, which would measure nothing', () => {
      const r = runStep(run, { env: { COVERAGE_COMMAND: '  ' } });
      assert.equal(r.code, 1);
      assert.match(r.out, /coverage-command input is empty/);
    });
  });
});
