// The e2e-gate action's logic: which e2e projects a change needs, and
// afterwards whether they really ran tests. One stage per call:
//
//   files  Git only, before any setup. Classifies the changed files:
//            * a file that decides how E2E runs (machinery)  -> run
//            * every file matches a skip pattern             -> skip
//            * anything else                                 -> nx
//          Not a pull request (no base branch), or all-projects -> run.
//   nx     After the workspace is installed. Names the e2e projects: every
//          one when the files stage said run, or when the scope command says
//          every project is affected; else the ones `nx show projects
//          --affected` names; none (skip) when it names none.
//   ran    After the run. Each project in the list must have a Playwright
//          JSON report with at least one passed test.
//
// WHY ASK FIRST. Installing browsers and building the app costs minutes, and
// for a change confined to CI files no e2e project is affected at all.
//
// WHY NAME THE PROJECTS. The run must run exactly this list, by name. Asking
// `nx affected` again at run time selected nothing for a change to the E2E
// machinery alone (no Nx project owns it), Nx printed "No tasks were run",
// and the check went green having tested nothing.
//
// WHY CHECK AFTERWARDS. A run step that Nx skipped, or a suite whose every
// test skipped itself, exits 0. A green E2E check must have tested something.
//
// FAIL SAFE: every answer the gate cannot reach cleanly (a failed fetch or
// diff, an empty diff, an Nx error, a scope command that fails) is "run".
// Skipping is only ever a positive, explained decision, written to the job
// summary, so a green check always says whether it tested anything.
//
// SHALLOW CHECKOUTS. The files stage diffs the two trees (`git diff BASE
// HEAD`), which needs no history. For a pull request's merge commit that is
// exactly the pull request's change; if the base moved after GitHub built the
// merge commit, the diff also holds the base's newer changes in reverse, which
// can only select more work, never less. Nx falls back to the same two-tree
// diff when it finds no merge base, so both stages see the same files.
//
// Node's standard library only, and nothing newer than Node 22.18: the files
// stage runs before setup, on the runner's own Node. That is also the first
// one that runs TypeScript as it is.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** An expected failure: printed as one `::error::` line. */
class GateError extends Error {}

/** Thrown by emit() to end the stage once it has its answer. */
class Answered extends Error {}

const words = (text: string | undefined) => (text ?? '').split(/\s+/).filter(Boolean);

/** Regular expressions, one per line. A broken one is the caller's typo, and fails loudly. */
function patterns(text: string | undefined, what: string): RegExp[] {
  return (text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((source) => {
      try {
        return new RegExp(source);
      } catch (error) {
        throw new GateError(`${what} has a pattern that is not a regular expression: ${source} (${(error as Error).message})`);
      }
    });
}

/** The file a workflow ref names: owner/repo/.github/workflows/ci.yml@refs/... -> .github/workflows/ci.yml */
export function workflowFile(ref: string | undefined): string {
  const match = /^[^/]+\/[^/]+\/(.+?)@/.exec(ref ?? '');
  return match ? match[1] : '';
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function write(file: string, text: string) {
  if (process.env[file]) appendFileSync(process.env[file], text);
}

/**
 * Writes the answer to the step's outputs and stdout, and the reason to the
 * job summary, then ends the stage. `projects` only from the nx stage, whose
 * answer the run reads.
 */
function emit(verdict: 'run' | 'skip' | 'nx', reason: string, projects?: string[], { summary = true }: { summary?: boolean } = {}): never {
  const lines = [`verdict=${verdict}`, `reason=${reason}`];
  if (projects !== undefined) {
    lines.push(`projects=${projects.join(' ')}`, `projects-json=${JSON.stringify(projects)}`);
  }
  write('GITHUB_OUTPUT', `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
  if (summary && verdict === 'skip') write('GITHUB_STEP_SUMMARY', `**E2E not run:** ${reason}\n`);
  if (summary && verdict === 'run') write('GITHUB_STEP_SUMMARY', `**E2E runs:** ${reason}\n`);
  throw new Answered();
}

function git(args: string[]) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function stageFiles(env: NodeJS.ProcessEnv) {
  if (env.ALL_PROJECTS === 'true') emit('run', 'all-projects is set: every e2e project runs, whatever changed');
  const base = env.BASE_REF ?? '';
  if (!base) emit('run', 'not a pull request (no base branch): every e2e project runs');
  const machinery = patterns(env.MACHINERY, 'machinery');
  const file = workflowFile(env.WORKFLOW_REF);
  if (file) machinery.push(new RegExp(`^${escapeRegExp(file)}$`));
  const skip = patterns(env.SKIP, 'skip');

  // `+` forces the remote-tracking ref, and a shallow checkout stays shallow;
  // see actions/setup-nx, which makes the same fetch.
  try {
    const shallow = git(['rev-parse', '--is-shallow-repository']).trim() === 'true';
    git(['fetch', '--no-tags', ...(shallow ? ['--depth=1'] : []), 'origin', `+${base}:refs/remotes/origin/${base}`]);
  } catch (error) {
    emit('run', `could not fetch origin/${base} (${firstLine(error)}), running E2E to be safe`);
  }
  let changed: string[];
  try {
    changed = git(['diff', '--name-only', '--no-renames', `origin/${base}`, 'HEAD']).split('\n').filter(Boolean);
  } catch (error) {
    emit('run', `could not diff origin/${base}..HEAD (${firstLine(error)}), running E2E to be safe`);
  }
  if (changed.length === 0) emit('run', `empty diff against origin/${base}, cannot classify the change, running E2E to be safe`);

  const decisive = changed.find((f) => machinery.some((re) => re.test(f)));
  if (decisive) emit('run', `the change edits ${decisive}, which decides how E2E runs, so E2E must prove it`);
  if (skip.length > 0 && changed.every((f) => skip.some((re) => re.test(f)))) {
    emit('skip', `every changed file (${changed.length}) matches a skip pattern, so no e2e project is affected`);
  }
  emit('nx', `${changed.length} changed file(s) outside the skip patterns, asking Nx`);
}

function firstLine(error: unknown): string {
  return String((error as { stderr?: string }).stderr || (error as Error).message).trim().split('\n')[0];
}

/** `npx nx show projects -t <target> [flags] --json`: the names, or null when Nx fails or answers anything but a list of names. */
function nxProjects(target: string, flags: string[] = []): string[] | null {
  const r = spawnSync('npx', ['nx', 'show', 'projects', '-t', target, ...flags, '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (r.status !== 0) return null;
  // Parsed, not pattern-matched: an empty selection is the JSON `[]`, and
  // anything that is not a JSON array of names must not read as "nothing".
  try {
    const list = JSON.parse(r.stdout);
    return Array.isArray(list) && list.every((n) => typeof n === 'string') ? list : null;
  } catch {
    return null;
  }
}

function stageNx(env: NodeJS.ProcessEnv) {
  const target = env.TARGET || 'e2e';
  const expected = words(env.EXPECTED_PROJECTS);
  const base = env.BASE_REF ? `origin/${env.BASE_REF}` : '';

  let all = nxProjects(target);
  if (all === null) {
    if (expected.length === 0) {
      throw new GateError(`Nx could not list the projects with the ${target} target, so there is nothing to name for the run. Its error is above.`);
    }
    emit('run', `nx could not list the projects with the ${target} target, running every expected one to be safe`, expected);
  }
  // A job that runs each project in a step of its own names them; a new or
  // renamed project then fails the pull request that makes it, instead of
  // never running.
  if (expected.length > 0) {
    const extra = all.filter((n) => !expected.includes(n));
    const missing = expected.filter((n) => !all.includes(n));
    if (extra.length > 0) {
      throw new GateError(`Nx has a project with the ${target} target that the E2E job does not run: ${extra.join(', ')}. Give it a run step and a ran check, and add it to expected-projects.`);
    }
    if (missing.length > 0) {
      throw new GateError(`expected-projects names ${missing.join(', ')}, but Nx lists only: ${all.join(', ') || 'none'}. Update expected-projects and the job's run steps.`);
    }
  }
  if (all.length === 0) throw new GateError(`No project has the ${target} target, so there is nothing to run. Check the target input.`);

  if (env.FILES_VERDICT === 'run') {
    // The files stage already explained it in the summary.
    emit('run', 'decided by the file check', all, { summary: false });
  }
  if (env.ALL_PROJECTS === 'true') emit('run', 'all-projects is set: every e2e project runs', all);
  if (!base) emit('run', 'not a pull request (no base branch): every e2e project runs', all);

  // A change Nx's graph cannot be trusted with (a root tool every project
  // runs through but none imports) affects every project. The command
  // decides; it reads the same base and head as nx affected.
  if (env.SCOPE_COMMAND) {
    const r = spawnSync('bash', ['-c', env.SCOPE_COMMAND], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, NX_BASE: base, NX_HEAD: 'HEAD' },
    });
    const answer = (r.stdout ?? '').trim().split('\n').pop() ?? '';
    const [scope, ...why] = answer.split(' ');
    if (r.status !== 0 || (scope !== 'all' && scope !== 'affected')) {
      emit('run', 'could not tell whether the change affects every project (the scope command failed or answered neither all nor affected), running every e2e project to be safe', all);
    }
    if (scope === 'all') emit('run', `every project is affected: ${why.join(' ') || 'the scope command says so'}`, all);
  }

  const affected = nxProjects(target, ['--affected', `--base=${base}`, '--head=HEAD']);
  if (affected === null) emit('run', 'nx could not compute the affected set, running every e2e project to be safe', all);
  if (affected.length === 0) emit('skip', `no e2e project affected (nx show projects --affected -t ${target} selected nothing)`, []);
  emit('run', `affected e2e project(s): ${affected.join(' ')}`, affected);
}

/**
 * Reads each project's report, which the run step deletes first, so a report
 * from an earlier run can never stand in for this one. Checks every project
 * before failing, so one run names every problem.
 */
function stageRan(env: NodeJS.ProcessEnv) {
  const chosen = words(env.PROJECTS);
  const only = env.ONLY ?? '';
  const template = env.REPORT_PATH || 'dist/.playwright/apps/{project}/results.json';
  // This runs only when the verdict is run, and run always names a project:
  // an empty list means the step lost the gate's answer.
  if (chosen.length === 0) {
    throw new GateError('This check got no project list (the projects input is empty), so it cannot tell what had to run. Pass the nx stage\'s projects output.');
  }
  let check = chosen;
  if (only) {
    if (!chosen.includes(only)) {
      console.log(`${only} was not chosen (the gate chose: ${chosen.join(' ')}); nothing to check.`);
      return;
    }
    check = [only];
  }
  let failed = 0;
  for (const project of check) {
    const report = template.split('{project}').join(project);
    const problem = ranTests(project, report);
    if (problem) {
      console.log(`::error::${problem}`);
      failed++;
    }
  }
  if (failed > 0) process.exitCode = 1;
}

/** Null when `report` shows a passed test; else what is wrong. */
function ranTests(project: string, report: string): string | null {
  if (!existsSync(report)) {
    return `${project} had to run, but Playwright wrote no report at ${report}: no test ran. Nx may have run no task ("No tasks were run"), the run step was skipped, or the Playwright config writes no JSON report there.`;
  }
  let counts: { passed: number; flaky: number; failed: number; skipped: number };
  try {
    const { stats } = JSON.parse(readFileSync(report, 'utf8'));
    const n = (key: string): number => {
      if (!Number.isInteger(stats?.[key])) throw new Error(`stats.${key} is not a count`);
      return stats[key];
    };
    // A test that passed on its retry is flaky, and passed; a skipped test did not run.
    counts = { passed: n('expected') + n('flaky'), flaky: n('flaky'), failed: n('unexpected'), skipped: n('skipped') };
  } catch (error) {
    return `Could not read the test counts from ${report}: ${(error as Error).message}`;
  }
  const line = `${project}: ${counts.passed} passed (${counts.flaky} of them on retry), ${counts.failed} failed, ${counts.skipped} skipped`;
  console.log(line);
  write('GITHUB_STEP_SUMMARY', `**${line}**\n`);
  if (counts.passed === 0) {
    return `${project} had to run, but Playwright passed no test (${counts.failed} failed, ${counts.skipped} skipped). A green E2E check must have tested something.`;
  }
  return null;
}

export function main(stage: string | undefined, env = process.env) {
  try {
    if (stage === 'files') stageFiles(env);
    else if (stage === 'nx') stageNx(env);
    else if (stage === 'ran') stageRan(env);
    else throw new GateError(`stage must be files, nx or ran, got '${stage ?? ''}'.`);
  } catch (error) {
    if (error instanceof Answered) return;
    if (error instanceof GateError) {
      console.log(`::error::${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2] ?? process.env.STAGE);
}
