// convex-e2e.yml: the job's shape (order, conditions, pins), and its own
// `run:` steps run for real with a fake `npx`: the secret environment, the
// caller's commands, the run of the chosen projects, and, end to end with the
// gate, the failure the check after the run exists for.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { REPO_ROOT, cleanUp, findJobStep, readWorkflow, runStep, scratchDir } from './harness.ts';

const FILE = path.join(REPO_ROOT, '.github', 'workflows', 'convex-e2e.yml');
const workflow = readWorkflow('convex-e2e.yml');
const job = workflow.jobs.e2e;
const steps = job.steps;
const step = (name: string) => findJobStep(workflow, 'e2e', name);
const named = (name: string) => {
  const found = steps.find((s) => s.name === name);
  if (!found) throw new Error(`no step named "${name}"`);
  return found;
};
const GATE = path.join(REPO_ROOT, 'actions', 'e2e-gate', 'gate.ts');

afterEach(cleanUp);

/** Records each call's arguments; FAKE_NPX_OUT is printed, FAKE_NPX_EXIT returned. */
const FAKE_NPX = '#!/bin/sh\necho "npx $*" >> "$FAKE_LOG"\n[ -n "$FAKE_NPX_OUT" ] && echo "$FAKE_NPX_OUT"\nexit "${FAKE_NPX_EXIT:-0}"\n';

function withLog(env = {}) {
  const dir = scratchDir('convex-e2e-');
  const log = path.join(dir, 'calls');
  writeFileSync(log, '');
  return { dir, log, env: { FAKE_LOG: log, ...env }, calls: () => readFileSync(log, 'utf8') };
}

describe('convex-e2e.yml: the job', () => {
  it('runs in this order', () => {
    assert.deepEqual(
      steps.map((s) => s.name),
      [
        'Checkout',
        'Mask the secret environment',
        'Classify the change for E2E',
        'Set up the Nx workspace',
        'Ask Nx which e2e projects run',
        "Add the caller's environment",
        'Start a throwaway Convex backend',
        'Prepare',
        'Resolve the Playwright version',
        'Restore the Playwright browsers',
        'Install the Playwright browsers',
        'Build',
        'Run the e2e projects',
        'Check that E2E ran tests',
        "Show the backend's logs",
        'Upload the Playwright report',
      ],
    );
  });

  it('decides before setup, and pays for nothing after a skip', () => {
    assert.equal(named('Classify the change for E2E').with.stage, 'files');
    assert.equal(named('Set up the Nx workspace').if, "steps.files.outputs.verdict != 'skip'");
    const ask = named('Ask Nx which e2e projects run');
    assert.equal(ask.id, 'gate');
    assert.equal(ask.if, "steps.files.outputs.verdict != 'skip'");
    assert.equal(ask.with['files-verdict'], '${{ steps.files.outputs.verdict }}');
    const later = steps.slice(steps.indexOf(ask) + 1, steps.indexOf(named("Show the backend's logs")));
    for (const s of later) assert.match(s.if, /^steps\.gate\.outputs\.verdict == 'run'/, s.name);
  });

  it('checks right after the run, keyed on the verdict rather than on the run step', () => {
    const check = named('Check that E2E ran tests');
    assert.equal(steps.indexOf(check), steps.indexOf(named('Run the e2e projects')) + 1);
    assert.equal(check.if, "steps.gate.outputs.verdict == 'run'");
    assert.deepEqual(check.with, { stage: 'ran', projects: '${{ steps.gate.outputs.projects }}', 'report-path': '${{ inputs.report-path }}' });
  });

  it('runs the chosen projects by name and uncached, never through nx affected', () => {
    const run = step('Run the e2e projects');
    assert.equal(run.env.PROJECTS, '${{ steps.gate.outputs.projects }}');
    assert.ok(run.run.includes('npx nx run-many -t "$TARGET" -p "$list"'));
    assert.ok(run.run.includes('--skip-nx-cache'));
    assert.ok(!run.run.includes('affected'));
  });

  it('shows the logs and uploads the report only on failure', () => {
    assert.equal(named("Show the backend's logs").if, "failure() && steps.backend.outcome == 'success'");
    assert.equal(named('Upload the Playwright report').if, "failure() && steps.gate.outputs.verdict == 'run'");
  });

  it('gives the job a time limit and read-only permissions', () => {
    assert.equal(job['timeout-minutes'], '${{ inputs.timeout-minutes }}');
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.equal(job.name, 'Playwright');
  });

  it("hands the secrets to the caller's commands only, never to the job's environment", () => {
    const holders = steps.filter((s) => JSON.stringify(s).includes('secrets.secret-env')).map((s) => s.name);
    assert.deepEqual(holders, ['Mask the secret environment', 'Prepare', 'Build', 'Run the e2e projects']);
    for (const name of holders.slice(1)) assert.ok(step(name).run.includes('unset SECRET_ENV'), name);
    assert.ok(!step('Mask the secret environment').run.includes('GITHUB_ENV'));
  });

  it('never interpolates a value into a script', () => {
    for (const s of steps) if (s.run) assert.ok(!s.run.includes('${{'), s.name);
  });

  it("pins this repository's actions by one full SHA, and setup-nx where nx-ci.yml does", () => {
    const text = readFileSync(FILE, 'utf8');
    const ours = [...text.matchAll(/uses: monkilabs\/\.github\/actions\/(e2e-gate|convex-local-backend)@(\S+) # (\S+)/g)];
    assert.equal(ours.length, 4);
    const shas = new Set(ours.map((m) => m[2]));
    assert.equal(shas.size, 1);
    assert.match([...shas][0], /^[0-9a-f]{40}$/);
    for (const m of ours) assert.equal(m[3], 'monkilabs/.github#11');
    const setupNx = (file: string) => /uses: monkilabs\/\.github\/actions\/setup-nx@(\S+ # \S+)/.exec(readFileSync(path.join(REPO_ROOT, '.github', 'workflows', file), 'utf8'))![1];
    assert.equal(setupNx('convex-e2e.yml'), setupNx('nx-ci.yml'));
  });
});

describe('convex-e2e.yml: the secret environment', () => {
  const mask = step('Mask the secret environment');

  it('masks each value, escaping % as the workflow command expects', () => {
    const r = runStep(mask, { env: { SECRET_ENV: 'API_KEY=abc%41def\r\nEMPTY=\n\nTOKEN=x=y' } });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual([...r.out.matchAll(/^::add-mask::(.*)$/gm)].map((m) => m[1]), ['abc%2541def', 'x=y']);
  });

  it('refuses a line that is not NAME=value, without printing it', () => {
    const r = runStep(mask, { env: { SECRET_ENV: 'A=1\nhunter2' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error::Line 2 of the secret-env secret is not NAME=value\./);
    assert.ok(!r.out.includes('hunter2'));
  });

  it('does nothing without the secret', () => {
    const r = runStep(mask, { env: { SECRET_ENV: '' } });
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
  });

  for (const name of ['Prepare', 'Build']) {
    it(`${name}: exports the secrets to the caller's command, skips an empty one, and drops the carrier`, () => {
      const { dir, env } = withLog();
      const r = runStep(step(name), {
        cwd: dir,
        env: {
          ...env,
          SECRET_ENV: 'API_KEY=a b$c\r\nEMPTY=\nTOKEN=x=y',
          COMMAND: 'echo "key=[$API_KEY] token=[$TOKEN] empty=${EMPTY-unset} carrier=${SECRET_ENV-unset}"',
        },
      });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /key=\[a b\$c\] token=\[x=y\] empty=unset carrier=unset/);
    });

    it(`${name}: fails with the caller's command`, () => {
      const r = runStep(step(name), { env: { SECRET_ENV: '', COMMAND: 'false; echo never' } });
      assert.equal(r.code, 1);
      assert.ok(!r.out.includes('never'));
    });
  }
});

describe("convex-e2e.yml: the caller's environment", () => {
  const add = step("Add the caller's environment");

  it('writes each NAME=value line to the job environment and refuses anything else', () => {
    const dir = scratchDir('convex-e2e-env-');
    const githubEnv = path.join(dir, 'env');
    writeFileSync(githubEnv, '');
    const ok = runStep(add, { env: { GITHUB_ENV: githubEnv, EXTRA_ENV: 'NEXT_PUBLIC_SITE_URL=https://example.com\n\nE2E_BROWSER=chromium' } });
    assert.equal(ok.code, 0, ok.out);
    assert.equal(readFileSync(githubEnv, 'utf8'), 'NEXT_PUBLIC_SITE_URL=https://example.com\nE2E_BROWSER=chromium\n');
    const bad = runStep(add, { env: { GITHUB_ENV: githubEnv, EXTRA_ENV: 'X<<EOF' } });
    assert.equal(bad.code, 1);
    assert.match(bad.out, /Line 1 of the env input is not NAME=value/);
  });
});

describe('convex-e2e.yml: Playwright', () => {
  it('reads the version from @playwright/test, and keys the cache by the browser set', () => {
    const dir = scratchDir('convex-e2e-pw-');
    mkdirSync(path.join(dir, 'node_modules', '@playwright', 'test'), { recursive: true });
    writeFileSync(path.join(dir, 'node_modules', '@playwright', 'test', 'package.json'), '{"version":"1.65.0"}');
    const r = runStep(step('Resolve the Playwright version'), { cwd: dir, env: { BROWSERS: 'chromium webkit' } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.output, 'version=1.65.0\nbrowsers=chromium-webkit\n');
    assert.match(named('Restore the Playwright browsers').with.key, /\$\{\{ steps\.playwright\.outputs\.version \}\}-\$\{\{ steps\.playwright\.outputs\.browsers \}\}$/);
  });

  it('fails when Playwright is not installed', () => {
    const r = runStep(step('Resolve the Playwright version'), { env: { BROWSERS: 'chromium' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /Neither @playwright\/test nor playwright is installed/);
  });

  it('installs the browsers on a miss, and only their system libraries on a hit', () => {
    const miss = withLog();
    runStep(step('Install the Playwright browsers'), { fakes: { npx: FAKE_NPX }, env: { ...miss.env, BROWSERS: 'chromium webkit', CACHE_HIT: '' } });
    assert.equal(miss.calls(), 'npx playwright install --with-deps chromium webkit\n');
    const hit = withLog();
    runStep(step('Install the Playwright browsers'), { fakes: { npx: FAKE_NPX }, env: { ...hit.env, BROWSERS: 'chromium', CACHE_HIT: 'true' } });
    assert.equal(hit.calls(), 'npx playwright install-deps chromium\n');
  });
});

describe('convex-e2e.yml: the run and the check after it', () => {
  const run = step('Run the e2e projects');
  const base = { TARGET: 'e2e', CONFIGURATION: '', E2E_ARGS: '', PARALLEL: '1', REPORT_PATH: 'dist/.playwright/apps/{project}/results.json', SECRET_ENV: '' };

  /** The check step as the workflow calls it: the gate's ran stage. */
  function check(cwd: string, projects: string) {
    const r = spawnSync(process.execPath, [GATE, 'ran'], {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', PROJECTS: projects, REPORT_PATH: base.REPORT_PATH },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  }

  function report(dir: string, project: string, expected: number) {
    const file = path.join(dir, 'dist', '.playwright', 'apps', project, 'results.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ stats: { expected, unexpected: 0, flaky: 0, skipped: 0 } }));
    return file;
  }

  it('passes the chosen projects to nx comma-separated, with the configuration and the Playwright arguments', () => {
    const { dir, env, calls } = withLog();
    const r = runStep(run, {
      cwd: dir,
      fakes: { npx: FAKE_NPX },
      env: { ...base, ...env, PROJECTS: 'web-e2e mobile-e2e', CONFIGURATION: 'ci', E2E_ARGS: '--max-failures=5 --retries=1', PARALLEL: '2' },
    });
    assert.equal(r.code, 0, r.out);
    assert.equal(calls(), 'npx nx run-many -t e2e -p web-e2e,mobile-e2e --parallel=2 --skip-nx-cache --output-style=stream -c ci -- --max-failures=5 --retries=1\n');
  });

  it('passes no configuration and no -- when there is none', () => {
    const { dir, env, calls } = withLog();
    runStep(run, { cwd: dir, fakes: { npx: FAKE_NPX }, env: { ...base, ...env, PROJECTS: 'web-e2e' } });
    assert.equal(calls(), 'npx nx run-many -t e2e -p web-e2e --parallel=1 --skip-nx-cache --output-style=stream\n');
  });

  it('refuses a run verdict that chose no project', () => {
    const { dir, env, calls } = withLog();
    const r = runStep(run, { cwd: dir, fakes: { npx: FAKE_NPX }, env: { ...base, ...env, PROJECTS: '' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /chose no e2e project/);
    assert.equal(calls(), '');
  });

  it('fails with the run', () => {
    const { dir, env } = withLog({ FAKE_NPX_EXIT: '1' });
    assert.equal(runStep(run, { cwd: dir, fakes: { npx: FAKE_NPX }, env: { ...base, ...env, PROJECTS: 'web-e2e' } }).code, 1);
  });

  // The failure the check exists for: the gate said run, Nx printed "No
  // tasks were run" and exited 0.
  it('fails the job when the run ran no task', () => {
    const { dir, env } = withLog({ FAKE_NPX_OUT: ' NX   No tasks were run' });
    const ran = runStep(run, { cwd: dir, fakes: { npx: FAKE_NPX }, env: { ...base, ...env, PROJECTS: 'web-e2e mobile-e2e' } });
    assert.equal(ran.code, 0);
    const r = check(dir, 'web-e2e mobile-e2e');
    assert.equal(r.code, 1);
    assert.match(r.out, /web-e2e had to run, but Playwright wrote no report/);
    assert.match(r.out, /mobile-e2e had to run, but Playwright wrote no report/);
  });

  it('does not let an earlier report stand in for a run that wrote none', () => {
    const { dir, env } = withLog();
    const stale = report(dir, 'web-e2e', 120);
    runStep(run, { cwd: dir, fakes: { npx: FAKE_NPX }, env: { ...base, ...env, PROJECTS: 'web-e2e' } });
    assert.equal(existsSync(stale), false);
    assert.equal(check(dir, 'web-e2e').code, 1);
  });

  it('passes when every chosen project wrote a report with passed tests', () => {
    const { dir } = withLog();
    report(dir, 'web-e2e', 12);
    report(dir, 'mobile-e2e', 3);
    assert.equal(check(dir, 'web-e2e mobile-e2e').code, 0);
  });

  it('exports the secrets to the run too', () => {
    const { dir, env } = withLog();
    const r = runStep(run, {
      cwd: dir,
      fakes: { npx: '#!/bin/sh\necho "token=[$TOKEN] carrier=${SECRET_ENV-unset}" >> "$FAKE_LOG"\n' },
      env: { ...base, ...env, PROJECTS: 'web-e2e', SECRET_ENV: 'TOKEN=t0k' },
    });
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(env.FAKE_LOG, 'utf8'), 'token=[t0k] carrier=unset\n');
  });
});
