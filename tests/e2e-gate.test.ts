// e2e-gate: the files stage against a real git origin and a shallow clone,
// the nx stage against a fake `npx` that answers like `nx show projects`, and
// the ran stage against Playwright JSON reports as Playwright writes them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { REPO_ROOT, cleanUp, findStep, readAction, runStep, scratchDir } from './harness.ts';

const GATE = path.join(REPO_ROOT, 'actions', 'e2e-gate', 'gate.ts');
const action = readAction('e2e-gate');

afterEach(cleanUp);

/**
 * `npx nx show projects -t e2e [--affected ...] --json`: FAKE_ALL for the
 * whole workspace, FAKE_AFFECTED with --affected. `fail` exits 1.
 */
const FAKE_NPX = [
  '#!/bin/sh',
  'echo "$*" >> "$FAKE_LOG"',
  'case "$*" in',
  '  "nx show projects -t e2e --affected"*) answer="$FAKE_AFFECTED" ;;',
  '  "nx show projects -t e2e --json") answer="$FAKE_ALL" ;;',
  '  *) echo "unexpected npx call: $*" >&2; exit 2 ;;',
  'esac',
  '[ "$answer" = fail ] && { echo "NX  failed" >&2; exit 1; }',
  'printf "%s\\n" "$answer"',
  '',
].join('\n');

/** A scope command like the source repos' `nx-affected.ts --scope-only`, recording the refs it reads. */
const SCOPE = 'echo "scope base=$NX_BASE head=$NX_HEAD" >> "$FAKE_LOG"; [ "$FAKE_SCOPE" = fail ] && exit 1; echo "$FAKE_SCOPE"';

const BOTH = '["mobile-e2e","web-e2e"]';

function gate(stage: string, { cwd = scratchDir('e2e-gate-'), env = {} }: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const bin = path.join(cwd, '.fake-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'npx'), FAKE_NPX);
  chmodSync(path.join(bin, 'npx'), 0o755);
  const output = path.join(bin, 'output');
  const summary = path.join(bin, 'summary');
  const log = path.join(bin, 'calls');
  for (const f of [output, summary, log]) writeFileSync(f, '');
  const r = spawnSync(process.execPath, [GATE, stage], {
    cwd,
    encoding: 'utf8',
    // From scratch: a test started from a git hook would hand GIT_DIR to the gate's git.
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1',
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      FAKE_LOG: log,
      FAKE_ALL: BOTH,
      FAKE_AFFECTED: '[]',
      FAKE_SCOPE: 'affected the lockfile did not change',
      BASE_REF: 'main',
      TARGET: 'e2e',
      ...env,
    },
  });
  const outputs: Record<string, string> = {};
  for (const line of readFileSync(output, 'utf8').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return { code: r.status, out: `${r.stdout}${r.stderr}`, outputs, summary: readFileSync(summary, 'utf8'), calls: readFileSync(log, 'utf8') };
}

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

/**
 * A shallow clone, as actions/checkout makes one, whose HEAD changes exactly
 * `files` on top of origin's main.
 */
function changeOnly(files: string[]) {
  const root = scratchDir('e2e-gate-repo-');
  const seed = path.join(root, 'seed');
  mkdirSync(seed);
  git(seed, 'init', '-q');
  writeFileSync(path.join(seed, 'README.md'), 'base\n');
  git(seed, 'add', 'README.md');
  git(seed, 'commit', '-q', '-m', 'base');
  git(root, 'clone', '-q', '--bare', seed, 'origin.git');
  git(root, 'clone', '-q', '--depth=1', `file://${path.join(root, 'origin.git')}`, 'work');
  const work = path.join(root, 'work');
  for (const file of files) {
    mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    writeFileSync(path.join(work, file), `${file}\n`);
    git(work, 'add', file);
  }
  git(work, 'commit', '-q', '--allow-empty', '-m', 'change');
  // The fetch the files stage makes must be what puts origin/main there.
  git(work, 'update-ref', '-d', 'refs/remotes/origin/main');
  return work;
}

describe('e2e-gate: files stage', () => {
  const machinery = ['^scripts/e2e-[^/]+\\.(sh|mjs)$', '^convex/e2eSeed\\.ts$'].join('\n');

  for (const file of ['scripts/e2e-backend.sh', 'scripts/e2e-email-sink.mjs', 'convex/e2eSeed.ts']) {
    it(`runs E2E for a change to ${file} alone, machinery no e2e project owns`, () => {
      const r = gate('files', { cwd: changeOnly([file]), env: { MACHINERY: machinery } });
      assert.equal(r.code, 0, r.out);
      assert.equal(r.outputs.verdict, 'run');
      assert.match(r.outputs.reason, new RegExp(`edits ${file.replace('.', '\\.')}`));
      assert.match(r.summary, /\*\*E2E runs:\*\*/);
    });
  }

  it('runs E2E for a change to the workflow that runs the gate, even under .github/', () => {
    const r = gate('files', {
      cwd: changeOnly(['.github/workflows/ci.yml']),
      env: { WORKFLOW_REF: 'example/app/.github/workflows/ci.yml@refs/pull/7/merge', SKIP: '^\\.github/' },
    });
    assert.equal(r.outputs.verdict, 'run');
  });

  it('skips a change confined to other workflows', () => {
    const r = gate('files', {
      cwd: changeOnly(['.github/workflows/deploy.yml']),
      env: { WORKFLOW_REF: 'example/app/.github/workflows/ci.yml@refs/pull/7/merge', SKIP: '^\\.github/' },
    });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.outputs.verdict, 'skip');
    assert.match(r.summary, /\*\*E2E not run:\*\* every changed file \(1\) matches a skip pattern/);
  });

  // A translation lane: catalogs the specs never render, but not English, which they do.
  const catalogs = '^packages/i18n/messages/(?!en\\.json$)[a-z][a-z]\\.json$';
  it('skips when every file matches one of several skip patterns', () => {
    const r = gate('files', { cwd: changeOnly(['packages/i18n/messages/cs.json', '.github/labeler.yml']), env: { SKIP: `^\\.github/\n${catalogs}` } });
    assert.equal(r.outputs.verdict, 'skip');
  });

  it('asks Nx when one file matches no skip pattern', () => {
    const r = gate('files', { cwd: changeOnly(['packages/i18n/messages/cs.json', 'packages/i18n/messages/en.json']), env: { SKIP: catalogs } });
    assert.equal(r.outputs.verdict, 'nx');
  });

  it('asks Nx about a test of the machinery, which is not machinery itself', () => {
    const r = gate('files', { cwd: changeOnly(['scripts/__tests__/e2e-backend.test.ts']), env: { MACHINERY: machinery } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.outputs.verdict, 'nx');
    assert.equal(r.outputs.projects, undefined);
  });

  it('runs E2E when the diff is empty and cannot be classified', () => {
    const r = gate('files', { cwd: changeOnly([]) });
    assert.equal(r.outputs.verdict, 'run');
    assert.match(r.outputs.reason, /empty diff/);
  });

  it('runs E2E when the base cannot be fetched', () => {
    const r = gate('files', { cwd: changeOnly(['apps/web/page.tsx']), env: { BASE_REF: 'no-such-branch' } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.outputs.verdict, 'run');
    assert.match(r.outputs.reason, /could not fetch origin\/no-such-branch/);
  });

  it('runs every project off a pull request, and with all-projects, without touching git', () => {
    const cwd = scratchDir('no-repo-');
    assert.equal(gate('files', { cwd, env: { BASE_REF: '' } }).outputs.verdict, 'run');
    assert.equal(gate('files', { cwd, env: { ALL_PROJECTS: 'true' } }).outputs.verdict, 'run');
  });

  it('fails on a machinery pattern that is not a regular expression', () => {
    const r = gate('files', { cwd: changeOnly(['a.ts']), env: { MACHINERY: 'scripts/(' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error::machinery has a pattern that is not a regular expression/);
  });
});

describe('e2e-gate: nx stage', () => {
  it('names every e2e project when the file stage said run, without asking nx affected', () => {
    const r = gate('nx', { env: { FILES_VERDICT: 'run', FAKE_AFFECTED: 'fail' } });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.outputs, {
      verdict: 'run',
      reason: 'decided by the file check',
      projects: 'mobile-e2e web-e2e',
      'projects-json': '["mobile-e2e","web-e2e"]',
    });
    assert.ok(!r.calls.includes('--affected'));
    // The file stage already wrote the reason.
    assert.equal(r.summary, '');
  });

  it('names only the affected projects when Nx decides', () => {
    const r = gate('nx', { env: { FILES_VERDICT: 'nx', FAKE_AFFECTED: '["web-e2e"]' } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.outputs.verdict, 'run');
    assert.equal(r.outputs.projects, 'web-e2e');
    assert.equal(r.outputs['projects-json'], '["web-e2e"]');
    assert.ok(r.calls.includes('nx show projects -t e2e --affected --base=origin/main --head=HEAD --json'));
  });

  it('asks the scope command at the same base and head as nx affected', () => {
    const r = gate('nx', { env: { FILES_VERDICT: 'nx', BASE_REF: 'release', SCOPE_COMMAND: SCOPE, FAKE_AFFECTED: '["web-e2e"]' } });
    assert.ok(r.calls.includes('scope base=origin/release head=HEAD'));
    assert.ok(r.calls.includes('--base=origin/release --head=HEAD'));
    assert.equal(r.outputs.projects, 'web-e2e');
  });

  it('names every e2e project, without asking nx affected, when the scope command says all', () => {
    const r = gate('nx', { env: { FILES_VERDICT: 'nx', SCOPE_COMMAND: SCOPE, FAKE_SCOPE: 'all root tooling changed: typescript@5.9.3', FAKE_AFFECTED: 'fail' } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.outputs.reason, 'every project is affected: root tooling changed: typescript@5.9.3');
    assert.equal(r.outputs.projects, 'mobile-e2e web-e2e');
    assert.ok(!r.calls.includes('--affected'));
  });

  for (const [what, scope] of [['fails', 'fail'], ['answers neither all nor affected', 'maybe']]) {
    it(`runs every e2e project when the scope command ${what}`, () => {
      const r = gate('nx', { env: { FILES_VERDICT: 'nx', SCOPE_COMMAND: SCOPE, FAKE_SCOPE: scope, FAKE_AFFECTED: '[]' } });
      assert.equal(r.code, 0, r.out);
      assert.equal(r.outputs.verdict, 'run');
      assert.equal(r.outputs.projects, 'mobile-e2e web-e2e');
    });
  }

  it('skips, choosing nothing, when Nx affects no e2e project', () => {
    const r = gate('nx', { env: { FILES_VERDICT: 'nx', FAKE_AFFECTED: '[]' } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.outputs.verdict, 'skip');
    assert.equal(r.outputs.projects, '');
    assert.equal(r.outputs['projects-json'], '[]');
    assert.match(r.summary, /\*\*E2E not run:\*\* no e2e project affected/);
  });

  for (const [what, affected] of [['nx fails', 'fail'], ['nx answers something that is not a list', '{"projects":[]}'], ['nx prints no JSON', 'NX  No projects']]) {
    it(`runs every e2e project when ${what}`, () => {
      const r = gate('nx', { env: { FILES_VERDICT: 'nx', FAKE_AFFECTED: affected } });
      assert.equal(r.code, 0, r.out);
      assert.equal(r.outputs.verdict, 'run');
      assert.equal(r.outputs.projects, 'mobile-e2e web-e2e');
    });
  }

  it('runs every project off a pull request', () => {
    const r = gate('nx', { env: { FILES_VERDICT: 'run', BASE_REF: '' } });
    assert.equal(r.outputs.projects, 'mobile-e2e web-e2e');
  });

  it('fails when Nx cannot list the e2e projects and none are expected: there is nothing to name', () => {
    const r = gate('nx', { env: { FILES_VERDICT: 'nx', FAKE_ALL: 'fail' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error::Nx could not list the projects with the e2e target/);
    assert.deepEqual(r.outputs, {});
  });

  it('runs every expected project when Nx cannot list them', () => {
    const r = gate('nx', { env: { FILES_VERDICT: 'nx', FAKE_ALL: 'fail', EXPECTED_PROJECTS: 'web-e2e mobile-e2e' } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.outputs.projects, 'web-e2e mobile-e2e');
  });

  it('fails on an e2e project a job with expected-projects does not run, instead of never running it', () => {
    const r = gate('nx', { env: { FILES_VERDICT: 'run', FAKE_ALL: '["admin-e2e","mobile-e2e","web-e2e"]', EXPECTED_PROJECTS: 'web-e2e mobile-e2e' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error::Nx has a project with the e2e target that the E2E job does not run: admin-e2e/);
    assert.deepEqual(r.outputs, {});
  });

  it('fails when an expected project is gone or renamed', () => {
    const r = gate('nx', { env: { FILES_VERDICT: 'nx', FAKE_ALL: '["web-e2e"]', EXPECTED_PROJECTS: 'web-e2e mobile-e2e' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /expected-projects names mobile-e2e/);
  });

  it('fails when no project has the target', () => {
    const r = gate('nx', { env: { FILES_VERDICT: 'run', FAKE_ALL: '[]' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /No project has the e2e target/);
  });
});

// The stats block of Playwright's JSON reporter, as it writes it for one
// passed and one skipped test, only a skipped test, and --pass-with-no-tests
// over no test at all; all three exit 0.
const stats = (counts: Record<string, unknown>) =>
  JSON.stringify({
    config: {},
    suites: [],
    errors: [],
    stats: { startTime: '2026-11-24T23:20:52.594Z', duration: 341.8, expected: 0, skipped: 0, unexpected: 0, flaky: 0, ...counts },
  });

function withReports(reports: Record<string, string>, template = 'dist/.playwright/apps/{project}/results.json') {
  const dir = scratchDir('e2e-gate-reports-');
  for (const [project, body] of Object.entries(reports)) {
    const file = path.join(dir, template.split('{project}').join(project));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  return dir;
}

describe('e2e-gate: ran stage', () => {
  it('passes a run with passed tests and writes the counts to the summary', () => {
    const r = gate('ran', { cwd: withReports({ 'web-e2e': stats({ expected: 1, skipped: 1 }) }), env: { PROJECTS: 'web-e2e' } });
    assert.equal(r.code, 0, r.out);
    assert.match(r.summary, /web-e2e: 1 passed \(0 of them on retry\), 0 failed, 1 skipped/);
  });

  it('counts a test that passed on its retry as passed', () => {
    const r = gate('ran', { cwd: withReports({ 'web-e2e': stats({ flaky: 2 }) }), env: { PROJECTS: 'web-e2e' } });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /web-e2e: 2 passed \(2 of them on retry\)/);
  });

  it('fails when Playwright wrote no report: Nx ran no task, or the run step skipped', () => {
    const r = gate('ran', { env: { PROJECTS: 'web-e2e' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error::web-e2e had to run, but Playwright wrote no report/);
  });

  for (const [what, body] of [['ran no test at all', stats({})], ['skipped every test', stats({ skipped: 1 })]]) {
    it(`fails a run that ${what}, though Playwright exited 0`, () => {
      const r = gate('ran', { cwd: withReports({ 'mobile-e2e': body }), env: { PROJECTS: 'mobile-e2e' } });
      assert.equal(r.code, 1);
      assert.match(r.out, /::error::mobile-e2e had to run, but Playwright passed no test/);
    });
  }

  for (const [what, body] of [
    ['is not JSON', 'Error: No tests found'],
    ['has no counts', JSON.stringify({ suites: [] })],
    ['has a count that is not a number', stats({ expected: 'many' })],
  ]) {
    it(`fails when the report ${what}`, () => {
      const r = gate('ran', { cwd: withReports({ 'web-e2e': body }), env: { PROJECTS: 'web-e2e' } });
      assert.equal(r.code, 1);
      assert.match(r.out, /::error::Could not read the test counts/);
    });
  }

  it('checks every chosen project and names each problem before failing', () => {
    const r = gate('ran', { cwd: withReports({ 'web-e2e': stats({ expected: 3 }) }), env: { PROJECTS: 'web-e2e mobile-e2e' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /web-e2e: 3 passed/);
    assert.match(r.out, /::error::mobile-e2e had to run, but Playwright wrote no report/);
  });

  it('passes a project the gate did not choose, reading no report, with only', () => {
    const r = gate('ran', { env: { PROJECTS: 'web-e2e', ONLY: 'mobile-e2e' } });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /mobile-e2e was not chosen/);
  });

  it('checks just the one project with only', () => {
    const r = gate('ran', { cwd: withReports({ 'web-e2e': stats({ expected: 1 }) }), env: { PROJECTS: 'web-e2e mobile-e2e', ONLY: 'web-e2e' } });
    assert.equal(r.code, 0, r.out);
  });

  it('fails when it gets no project list, which a run verdict always has', () => {
    const r = gate('ran', { cwd: withReports({ 'web-e2e': stats({ expected: 5 }) }), env: { PROJECTS: '' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /the projects input is empty/);
  });

  it('reads a lane with a report folder of its own through report-path', () => {
    const template = 'dist/.playwright/apps/{project}-signed-in/results.json';
    const r = gate('ran', { cwd: withReports({ 'web-e2e': stats({ expected: 8 }) }, template), env: { PROJECTS: 'web-e2e', REPORT_PATH: template } });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /web-e2e: 8 passed/);
  });

  it('refuses a stage it does not know', () => {
    const r = gate('all');
    assert.equal(r.code, 1);
    assert.match(r.out, /stage must be files, nx or ran/);
  });
});

describe('e2e-gate: action.yml', () => {
  const step = findStep(action, 'Gate');

  it('passes every input through the environment, never into the script', () => {
    assert.equal(step.run, 'node "$GITHUB_ACTION_PATH/gate.ts" "$STAGE"');
    for (const name of Object.keys(action.inputs)) {
      const variable = name.toUpperCase().replace(/-/g, '_');
      assert.equal(step.env[variable], `\${{ inputs.${name} }}`, `input ${name}`);
    }
  });

  it('defaults to the pull request base and the workflow running it', () => {
    assert.equal(action.inputs['base-ref'].default, '${{ github.base_ref }}');
    assert.equal(action.inputs['workflow-ref'].default, '${{ github.workflow_ref }}');
    assert.equal(action.inputs.skip.default, '^\\.github/');
  });

  it('runs gate.ts from the action directory', () => {
    const r = runStep(step, {
      env: { GITHUB_ACTION_PATH: path.dirname(GATE), STAGE: 'ran', PROJECTS: '' },
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /the projects input is empty/);
  });
});
