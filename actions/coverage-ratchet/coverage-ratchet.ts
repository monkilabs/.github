// Coverage ratchet: holds each project's test coverage to a committed baseline
// file, so coverage can only go up. action.yml wires its inputs to this script
// as environment variables; the rules, and why each exists, are here.
//
//   check    compares a run's coverage summaries with the baseline and fails
//            naming every project and metric that fell more than the tolerance
//            below it. It writes nothing, and an improvement never fails.
//   ratchet  makes the same checks, then rewrites the baseline upward to what
//            was measured, never lower, but for a drop forgiven as below. When
//            a check fails it writes nothing.
//
// THE TOLERANCE. V8 counts branches slightly differently from one platform to
// another (same source, different bytecode), so a run on one machine can read
// a few hundredths below a baseline another measured. 0.3 points absorbs that
// noise and still catches a real regression: deleting tests moves a metric by
// a point or more. A dip inside it never lowers the baseline either, or
// coverage would erode 0.3 points at a time.
//
// THE DELETE-TESTS GUARD. With `passWithNoTests`, deleting every test of a
// project makes the test run pass, and the coverage summary it still writes
// holds no numbers ("Unknown"). A project whose baseline records coverage must
// keep producing numbers; a missing summary or one without numbers fails it. A
// project that never had coverage (all zeros) is exempt.
//
// REMOVED COVERED CODE. A percentage falls when well-tested code is deleted or
// moved to another project, though no line lost its test: the covered count
// and the total fall together, the uncovered count does not rise. A baseline
// entry may therefore carry `uncovered`, each metric's `total - covered` when
// it was written. A drop past the tolerance is forgiven, with a notice, when
// the entry that supplied the compared number holds that metric's count and
// the run's uncovered count is no higher; ratchet then writes the lower
// percentage, so the baseline tracks what is there. An entry without counts
// keeps the plain rule. Deleting tests raises the uncovered count, so it still
// fails, and so does a metric under the policy's target.
//
// With a floor, a count comes from the floor: where the floor holds the
// project, a count it lacks forgives nothing, and the pull request's own count
// is used only up to the floor's. The pull request's copy of the counts is as
// editable as its percentages, and the whole-file floor check compares only
// the percentages.
//
// Counts are refreshed, for every project measured, only when ratchet writes
// the file: when a percentage changed, or a measured project's entry lacks a
// count (which migrates an entry without counts, once). Rewriting the file
// whenever a count drifted would make a commit of nearly every merge. So a
// count can lag what is there: one that lags low forgives less than it could,
// until the next write; one that lags high forgives that many more uncovered
// items.
//
// THE FLOOR. In a pull request the baseline file is the pull request's own
// copy, so it could lower a number, or delete a project's entry, and pass. The
// floor is a copy it cannot edit: the default branch's, read through the API
// or written to a file by an earlier step. Every metric is held to the higher
// of the two, and a baseline file below the floor fails even when no project
// was measured, because a change to the baseline file alone affects no project
// and so starts no coverage run. The default branch's copy is read as of the
// commit HEAD left it, not its tip: the run measured code without whatever the
// default branch merged since, and its baseline rises after most merges, so
// the tip's numbers would fail branches that changed nothing until they were
// rebased.
//
// THE POLICY. The baseline only stops coverage from falling. The optional
// policy file says where it must be: every metric at `target` or better (less
// the same tolerance), unless the project lists that metric under
// `exemptions` with a reason. An exemption without a reason is the silent gap
// the policy exists to close, so it is refused.
//
// WHERE SUMMARIES ARE. Each project writes Istanbul's json-summary
// (coverage-summary.json) into a directory named for the project, at any depth
// under the coverage directory: coverage/apps/web/ for the project `web`. The
// name is found, not mapped: with a hand-kept map, a project nobody added to it
// passed without ever being checked.
//
// Node's standard library only, so it runs on whatever Node the job has.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Metric = 'lines' | 'statements' | 'branches' | 'functions';
/** Uncovered items per metric, as far as they are known. */
type Counts = Partial<Record<Metric, number>>;
/** A project's percentages. */
type Entry = Record<Metric, number> & { uncovered?: Counts };
export type Baseline = Record<string, Entry>;

export interface Policy {
  target: number;
  exemptions: Record<string, { metrics: Metric[]; reason: string }>;
}

/** Istanbul's json-summary, as far as this reads it, before anything of it was checked. */
export type Summary = { total?: Partial<Record<Metric, { pct?: unknown; total?: unknown; covered?: unknown }>> } | null;

/** What the report says of one project. */
interface Row {
  project: string;
  cells: Partial<Record<Metric, string>>;
  note: string;
}

export const METRICS: Metric[] = ['lines', 'statements', 'branches', 'functions'];
const SUMMARY_FILE = 'coverage-summary.json';

/** A problem with the inputs or the files they name: the run fails before any comparison. */
export class InputError extends Error {}

const zeros = () => Object.fromEntries(METRICS.map((metric) => [metric, 0])) as Record<Metric, number>;
const round2 = (value: number) => Math.round(value * 100) / 100;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// A name reaches the log and its annotations, where a control character could
// open a workflow command of its own. `__proto__` would set an object's
// prototype rather than a key.
function checkName(name: string, where: string) {
  if (name === '' || name === '__proto__' || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new InputError(`${where}: the project name ${JSON.stringify(name)} is empty, reserved or holds a control character`);
  }
  // A bracket or quote in a name means a list was split as text, such as a
  // JSON array: its pieces name no project, so the projects it listed would
  // lose the delete-tests guard without a word.
  if (/["'[\]]/.test(name)) {
    throw new InputError(`${where}: the project name ${JSON.stringify(name)} holds a bracket or a quote; give names separated by spaces, commas or newlines, or one JSON array`);
  }
}

/** `projects` as text: 'all', names separated by spaces, commas or newlines, or a JSON array of names. */
function parseProjects(text: string): 'all' | string[] {
  const trimmed = text.trim();
  if (trimmed === 'all') return 'all';
  if (trimmed.startsWith('[')) {
    let list: unknown;
    try {
      list = JSON.parse(trimmed);
    } catch {
      throw new InputError('projects starts with [ but is not a JSON array');
    }
    if (!Array.isArray(list) || !list.every((name) => typeof name === 'string')) {
      throw new InputError('projects as JSON must be an array of names');
    }
    return list;
  }
  return trimmed.split(/[\s,]+/).filter(Boolean);
}

/** `name` is how the file is named in a message: as its input gave it. */
function readJson(file: string, what: string, name = file): unknown {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new InputError(`${what} ${name} could not be read: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new InputError(`${what} ${name} is not JSON: ${(error as Error).message}`);
  }
}

/**
 * A baseline maps each project to its four metrics, each a finite number, and
 * optionally `uncovered`: some of those metrics mapped to a count of uncovered
 * items, a whole number. Other keys are dropped.
 */
export function parseBaseline(raw: unknown, where: string): Baseline {
  if (!isObject(raw)) throw new InputError(`${where} must map each project to its four metrics`);
  const baseline: Baseline = {};
  for (const [project, metrics] of Object.entries(raw)) {
    checkName(project, where);
    baseline[project] = {} as Entry;
    for (const metric of METRICS) {
      const value = isObject(metrics) ? metrics[metric] : undefined;
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new InputError(`${where}: ${project}.${metric} must be a number`);
      }
      baseline[project][metric] = value;
    }
    const uncovered = isObject(metrics) ? metrics.uncovered : undefined;
    if (uncovered === undefined) continue;
    if (!isObject(uncovered)) throw new InputError(`${where}: ${project}.uncovered must map metrics to counts`);
    baseline[project].uncovered = {};
    for (const [metric, count] of Object.entries(uncovered)) {
      if (!METRICS.includes(metric as Metric)) {
        throw new InputError(`${where}: ${project}.uncovered names "${metric}", which is not one of ${METRICS.join(', ')}`);
      }
      if (!Number.isInteger(count) || (count as number) < 0) {
        throw new InputError(`${where}: ${project}.uncovered.${metric} must be a whole number, 0 or more`);
      }
    }
    // In the metrics' order, whatever the file's, so a rewrite is stable.
    for (const metric of METRICS) if (Object.hasOwn(uncovered, metric)) baseline[project].uncovered![metric] = uncovered[metric] as number;
  }
  return baseline;
}

/** The policy: a target, and the project metrics exempt from it, each with a reason. Other keys (comments) are ignored. */
export function parsePolicy(raw: unknown, where: string): Policy {
  if (!isObject(raw)) throw new InputError(`${where} must be an object with a target`);
  if (typeof raw.target !== 'number' || !(raw.target > 0 && raw.target <= 100)) {
    throw new InputError(`${where}: \`target\` must be a percentage`);
  }
  const rawExemptions = raw.exemptions ?? {};
  if (!isObject(rawExemptions)) throw new InputError(`${where}: \`exemptions\` must map projects to their exemptions`);
  const exemptions: Policy['exemptions'] = {};
  for (const [project, exemption] of Object.entries(rawExemptions)) {
    checkName(project, where);
    const metrics = isObject(exemption) ? exemption.metrics : undefined;
    const reason = isObject(exemption) ? exemption.reason : undefined;
    if (!Array.isArray(metrics) || metrics.length === 0 || metrics.some((metric) => !METRICS.includes(metric))) {
      throw new InputError(`${where}: ${project}.metrics must list some of ${METRICS.join(', ')}`);
    }
    if (typeof reason !== 'string' || reason.trim() === '') {
      throw new InputError(`${where}: ${project} needs a reason for its exemption`);
    }
    exemptions[project] = { metrics: [...metrics], reason };
  }
  return { target: raw.target, exemptions };
}

/** Every coverage-summary.json under `dir`, by the name of the directory that holds it. */
export function findSummaries(dir: string): Map<string, string> {
  const found = new Map<string, string>();
  if (!existsSync(dir)) return found;
  let entries: (string | Buffer)[];
  try {
    entries = readdirSync(dir, { recursive: true });
  } catch (error) {
    throw new InputError(`The coverage directory ${dir} could not be read: ${(error as Error).message}`);
  }
  const files = entries
    .map(String)
    .filter((file) => path.basename(file) === SUMMARY_FILE)
    .sort();
  for (const file of files) {
    const at = path.join(dir, file);
    const parent = path.dirname(file);
    if (parent === '.') {
      throw new InputError(`${at} names no project: each project writes its summary into a directory named for it`);
    }
    const project = path.basename(parent);
    checkName(project, at);
    if (found.has(project)) {
      throw new InputError(
        `Two coverage summaries for the project "${project}": ${found.get(project)} and ${at}.` +
          ' A project is the name of the directory that holds its summary, so each needs its own.',
      );
    }
    found.set(project, at);
  }
  return found;
}

/** A metric's percentage from a summary, rounded to two decimals; null when Unknown or absent. */
function readPct(summary: Summary, metric: Metric): number | null {
  const raw = summary?.total?.[metric]?.pct;
  let value: number | null = null;
  if (typeof raw === 'number') value = raw;
  else if (typeof raw === 'string' && raw.trim() !== '' && raw !== 'Unknown') value = Number(raw);
  return value !== null && Number.isFinite(value) ? round2(value) : null;
}

/** A metric's uncovered count from a summary, `total - covered`; null when the summary does not say. */
function readUncovered(summary: Summary, metric: Metric): number | null {
  const total = summary?.total?.[metric]?.total as number;
  const covered = summary?.total?.[metric]?.covered as number;
  if (!Number.isInteger(total) || !Number.isInteger(covered) || covered < 0 || covered > total) return null;
  return total - covered;
}

const UNIT = { lines: 'line', statements: 'statement', branches: 'branch', functions: 'function' };

/**
 * Compares the summaries with the baseline. `projects` is 'all' (every project
 * the baseline and the floor list was measured) or the names this run
 * measured, which may be none. A project with a summary is always checked.
 * Pure: it reads and writes no file. Returns the failures, notices, a report
 * row per project, and the baseline to write in `next`: `changed` when a
 * percentage or a project differs from `baseline`, `countsMissing` when a
 * measured project's entry lacks a count the run measured. `next` carries the
 * run's counts for every project measured.
 */
export function evaluate({ baseline, floor = null, policy = null, summaries, projects = 'all', tolerance = 0.3 }: {
  baseline: Baseline;
  floor?: Baseline | null;
  policy?: Policy | null;
  summaries: Map<string, Summary>;
  projects?: 'all' | string[];
  tolerance?: number;
}) {
  const effective = structuredClone(baseline);
  const next = structuredClone(baseline);
  const failures: string[] = [];
  const notices: string[] = [];
  const report: Row[] = [];
  let changed = false;
  let countsMissing = false;

  // The stored uncovered count that may forgive each metric's drop, from the
  // entry that supplied the compared number; see the header.
  const counts: Record<string, Counts> = {};
  for (const [project, entry] of Object.entries(baseline)) counts[project] = { ...entry.uncovered };

  let floorFailed = false;
  if (floor !== null) {
    for (const [project, floorEntry] of Object.entries(floor)) {
      const floorCounts = floorEntry.uncovered ?? {};
      const own = Object.hasOwn(effective, project) ? effective[project] : undefined;
      if (own === undefined) {
        effective[project] = structuredClone(floorEntry);
        counts[project] = { ...floorCounts };
        failures.push(`${project}: the baseline file has no entry for it, and the floor has`);
        floorFailed = true;
        continue;
      }
      for (const metric of METRICS) {
        const ownCount = counts[project][metric];
        const floorCount = floorCounts[metric];
        let count: number | undefined;
        if (own[metric] < floorEntry[metric]) count = floorCount;
        else if (ownCount !== undefined && floorCount !== undefined) count = Math.min(ownCount, floorCount);
        if (count === undefined) delete counts[project][metric];
        else counts[project][metric] = count;
      }
      const lower = METRICS.filter((metric) => own[metric] < floorEntry[metric]);
      if (lower.length === 0) continue;
      const detail = lower.map((metric) => `${metric} ${own[metric]} < ${floorEntry[metric]}`).join(', ');
      failures.push(`${project}: the baseline file is below the floor (${detail})`);
      floorFailed = true;
      for (const metric of lower) own[metric] = floorEntry[metric];
    }
  }

  const guarded = projects === 'all' ? Object.keys(effective) : projects;
  const known = Object.keys(effective);
  const extra = [...new Set([...guarded, ...summaries.keys()])].filter((project) => !known.includes(project)).sort();
  const checked = [...known.filter((project) => guarded.includes(project) || summaries.has(project)), ...extra];
  for (const project of extra) {
    effective[project] = zeros();
    counts[project] = {};
  }

  if (policy !== null) {
    for (const project of Object.keys(policy.exemptions)) {
      if (!Object.hasOwn(effective, project)) {
        throw new InputError(`The policy exempts "${project}", which no baseline, floor or summary names`);
      }
    }
  }

  for (const project of checked) {
    const base = effective[project];
    const wasTested = METRICS.some((metric) => base[metric] > 0);
    const summary = summaries.get(project);
    const row: Row = { project, cells: {}, note: '' };
    report.push(row);

    if (summary === undefined) {
      if (wasTested) {
        row.note = 'no coverage summary ↓';
        failures.push(
          `${project}: no coverage summary, though the baseline records coverage for it. Were its tests removed, or did its coverage run fail?`,
        );
      } else {
        row.note = 'not tested';
      }
      continue;
    }

    // A project's first summary gives it an entry, from zero.
    if (!Object.hasOwn(next, project)) {
      next[project] = zeros();
      changed = true;
    }

    let numeric = 0;
    const measuredCounts: Counts = {};
    for (const metric of METRICS) {
      const actual = readPct(summary, metric);
      if (actual === null) {
        row.cells[metric] = 'unknown';
        continue;
      }
      numeric += 1;
      const uncovered = readUncovered(summary, metric);
      if (uncovered !== null) measuredCounts[metric] = uncovered;
      const was = base[metric];
      const stored = counts[project][metric];
      if (actual < was - tolerance) {
        if (stored !== undefined && uncovered !== null && uncovered <= stored) {
          row.cells[metric] = `${was} -> ${actual} ↓ forgiven`;
          notices.push(
            `${project}: ${metric} fell from ${was} to ${actual}, but no ${UNIT[metric]} lost its test` +
              ` (uncovered ${stored} → ${uncovered}): covered code was removed or moved.`,
          );
          next[project][metric] = actual;
          changed = true;
        } else {
          row.cells[metric] = `${was} -> ${actual} ↓`;
          const why = stored === undefined || uncovered === null ? '' : ` (uncovered ${stored} → ${uncovered})`;
          failures.push(`${project}: ${metric} fell from ${was} to ${actual}${why}`);
        }
      } else if (actual > was) {
        row.cells[metric] = `${was} -> ${actual} ↑`;
        if (actual > next[project][metric]) {
          next[project][metric] = actual;
          changed = true;
        }
      } else {
        row.cells[metric] = `${was} -> ${actual} =`;
      }

      // The policy's target gets the ratchet's tolerance, so the two never
      // disagree about what counts as measurement noise.
      if (policy !== null) {
        const exempt = Object.hasOwn(policy.exemptions, project) && policy.exemptions[project].metrics.includes(metric);
        if (!exempt && actual < policy.target - tolerance) {
          row.cells[metric] += ` (below ${policy.target}%)`;
          failures.push(`${project}: ${metric} is ${actual}, below the ${policy.target}% target, and the policy does not exempt it`);
        } else if (exempt && actual >= policy.target) {
          notices.push(`${project} ${metric} is at ${actual}%, the target or above: take it out of its exemption in the policy.`);
        }
      }
    }

    // The run's counts replace the entry's, in case the file is written.
    const had = next[project].uncovered ?? {};
    if (Object.keys(measuredCounts).some((metric) => !Object.hasOwn(had, metric))) countsMissing = true;
    delete next[project].uncovered;
    if (Object.keys(measuredCounts).length > 0) next[project].uncovered = measuredCounts;

    if (numeric === 0) {
      if (wasTested) {
        row.note = 'no numbers ↓';
        failures.push(`${project}: its coverage summary has no numbers, though the baseline records coverage for it. Were its tests removed?`);
      } else {
        row.note = 'no numbers';
      }
    }
  }

  return { failures, notices, report, next, changed, countsMissing, floorFailed };
}

/** Reads the options from the environment action.yml sets. */
export function readOptions(env: NodeJS.ProcessEnv) {
  const mode = env.MODE ?? '';
  if (mode !== 'check' && mode !== 'ratchet') throw new InputError(`mode must be 'check' or 'ratchet', got '${mode}'`);
  const flag = (name: string, value: string | undefined) => {
    const v = (value ?? '').trim();
    if (v === '' || v === 'false') return false;
    if (v === 'true') return true;
    throw new InputError(`${name} must be 'true' or 'false', got '${v}'`);
  };
  const floorFromDefaultBranch = flag('floor-from-default-branch', env.FLOOR_FROM_DEFAULT_BRANCH);
  const push = flag('push', env.PUSH);
  const floor = (env.FLOOR ?? '').trim();
  const toleranceText = (env.TOLERANCE ?? '').trim() || '0.3';
  const tolerance = Number(toleranceText);
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new InputError(`tolerance must be a number of points, 0 or more, got '${toleranceText}'`);
  const projects = parseProjects(env.PROJECTS ?? 'all');
  if (projects !== 'all') for (const project of projects) checkName(project, 'projects');
  if (mode === 'ratchet' && (floor !== '' || floorFromDefaultBranch)) {
    throw new InputError('A floor is for check mode: ratchet runs on the default branch, whose baseline is its own');
  }
  if (floor !== '' && floorFromDefaultBranch) throw new InputError('Give floor or floor-from-default-branch, not both');
  if (push && mode !== 'ratchet') throw new InputError('push needs mode: ratchet');
  return {
    mode,
    baseline: (env.BASELINE ?? '').trim() || 'coverage-baseline.json',
    coverageDir: (env.COVERAGE_DIR ?? '').trim() || 'coverage',
    policy: (env.POLICY ?? '').trim(),
    projects,
    floor,
    floorFromDefaultBranch,
    tolerance,
  };
}

const encodePath = (value: string) => value.split('/').map(encodeURIComponent).join('/');

/**
 * The baseline file as of the commit HEAD left the default branch, through the
 * GitHub API: a shallow checkout cannot find that commit itself. Returns
 * `floor: null` when the file did not exist there (the change that adds the
 * baseline); any other failure throws, because checking without the floor that
 * was asked for is the hole it closes.
 */
export async function fetchDefaultBranchFloor({ apiUrl, token, repository, defaultBranch, head, file }: {
  apiUrl: string;
  token: string;
  repository: string | undefined;
  /** Empty asks GitHub. */
  defaultBranch: string;
  head: string;
  file: string;
}): Promise<{ floor: Baseline | null; fork: string; branch: string }> {
  if (!token) throw new InputError('floor-from-default-branch needs github-token');
  if (!/^[^/\s]+\/[^/\s]+$/.test(repository ?? '')) throw new InputError(`GITHUB_REPOSITORY must be owner/name, got '${repository}'`);
  const call = async (pathname: string, accept = 'application/vnd.github+json') => {
    try {
      return await fetch(`${apiUrl.replace(/\/+$/, '')}/repos/${repository}${pathname}`, {
        headers: {
          Accept: accept,
          Authorization: `Bearer ${token}`,
          'User-Agent': 'coverage-ratchet',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
    } catch (error) {
      throw new InputError(`The GitHub API could not be reached for the floor: ${(error as Error).message}`);
    }
  };

  let branch: string | undefined = defaultBranch;
  if (!branch) {
    const res = await call('');
    if (!res.ok) throw new InputError(`GitHub did not name the default branch: HTTP ${res.status}`);
    branch = ((await res.json()) as { default_branch?: string } | null)?.default_branch;
    if (typeof branch !== 'string' || branch === '') throw new InputError('GitHub did not name the default branch');
  }

  const compare = await call(`/compare/${encodePath(branch)}...${head}?per_page=1`);
  if (!compare.ok) throw new InputError(`GitHub could not compare ${head} with ${branch}: HTTP ${compare.status}`);
  const fork = ((await compare.json()) as { merge_base_commit?: { sha?: string } } | null)?.merge_base_commit?.sha;
  if (typeof fork !== 'string' || !/^[0-9a-f]{40}$/.test(fork)) {
    throw new InputError(`GitHub did not name the commit ${head} left ${branch} at (got ${JSON.stringify(fork)})`);
  }

  const content = await call(`/contents/${encodePath(file)}?ref=${fork}`, 'application/vnd.github.raw+json');
  if (content.status === 404) return { floor: null, fork, branch };
  if (!content.ok) throw new InputError(`GitHub did not return ${file} at ${fork}: HTTP ${content.status}`);
  const text = await content.text();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new InputError(`${file} at ${fork} on ${branch} is not JSON: ${(error as Error).message}`);
  }
  return { floor: parseBaseline(raw, `The floor (${file} at ${fork})`), fork, branch };
}

function git(args: string[], cwd: string): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    throw new InputError(`git ${args.join(' ')} failed: ${String((error as { stderr?: string }).stderr ?? (error as Error).message).trim()}`);
  }
}

// Workflow commands end at a newline, and % is their escape character.
const escapeData = (text: string) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/**
 * Replaces the file by renaming a sibling over it, so a run stopped mid-write
 * leaves the old baseline or the new one, never half of one.
 */
function writeJsonAtomic(file: string, data: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

function formatReport(report: Row[]): string[] {
  const width = Math.max(0, ...report.map((row) => row.project.length)) + 1;
  return report.map((row) => {
    const label = `  ${`${row.project}:`.padEnd(width)}`;
    if (row.note !== '' && Object.keys(row.cells).length === 0) return `${label}  (${row.note})`;
    const cells = METRICS.filter((metric) => metric in row.cells).map((metric) => `${metric} ${row.cells[metric]}`);
    return `${label}  ${cells.join('  ')}${row.note !== '' ? `  (${row.note})` : ''}`;
  });
}

function stepSummary({ mode, report, failures, notices }: { mode: string; report: Row[]; failures: string[]; notices: string[] }): string {
  const cell = (text: string) => text.replace(/\|/g, '\\|');
  const lines = [`### Coverage ratchet (${mode})`, ''];
  if (report.length > 0) {
    lines.push(`| Project | ${METRICS.join(' | ')} |`, `| --- |${' --- |'.repeat(METRICS.length)}`);
    for (const row of report) {
      const cells = METRICS.map((metric) => cell(row.cells[metric] ?? row.note));
      lines.push(`| ${cell(row.project)} | ${cells.join(' | ')} |`);
    }
    lines.push('');
  } else {
    lines.push('No project was measured.', '');
  }
  if (failures.length > 0) lines.push('**Failed:**', '', ...failures.map((f) => `- ${f}`), '');
  if (notices.length > 0) lines.push(...notices.map((n) => `- ${n}`), '');
  return `${lines.join('\n')}\n`;
}

/** Runs the action's step. Returns the exit code; `print` receives each output line. */
export async function main({ env = process.env, cwd = process.cwd(), print = console.log }: { env?: NodeJS.ProcessEnv; cwd?: string; print?: (line: string) => void } = {}): Promise<number> {
  try {
    const options = readOptions(env);
    const at = (file: string) => path.resolve(cwd, file);

    if (!existsSync(at(options.baseline))) {
      throw new InputError(`The baseline file ${options.baseline} does not exist. To start, commit it holding {}.`);
    }
    const baseline = parseBaseline(readJson(at(options.baseline), 'The baseline file', options.baseline), `The baseline file ${options.baseline}`);

    let floor: Baseline | null = null;
    if (options.floor !== '') {
      floor = parseBaseline(readJson(at(options.floor), 'The floor', options.floor), `The floor ${options.floor}`);
      print(`Floor: ${options.floor}.`);
    } else if (options.floorFromDefaultBranch) {
      const file = path.posix.normalize(`${git(['rev-parse', '--show-prefix'], cwd)}${options.baseline.replace(/\\/g, '/')}`);
      if (path.posix.isAbsolute(file) || file.startsWith('../')) {
        throw new InputError(`floor-from-default-branch needs a baseline inside the repository, got ${options.baseline}`);
      }
      const fetched = await fetchDefaultBranchFloor({
        apiUrl: env.GITHUB_API_URL || 'https://api.github.com',
        token: env.API_TOKEN ?? '',
        repository: env.GITHUB_REPOSITORY,
        defaultBranch: (env.DEFAULT_BRANCH ?? '').trim(),
        head: git(['rev-parse', 'HEAD'], cwd),
        file,
      });
      floor = fetched.floor;
      if (floor === null) {
        print(`::warning::${escapeData(`${fetched.branch} had no ${file} at ${fetched.fork}, where this run left it, so no floor applies.`)}`);
      } else {
        print(`Floor: ${file} at ${fetched.fork}, where this run left ${fetched.branch}.`);
      }
    }

    const summaries = new Map<string, Summary>();
    for (const [project, file] of findSummaries(at(options.coverageDir))) {
      summaries.set(project, readJson(file, 'The coverage summary', path.relative(cwd, file)) as Summary);
    }

    const policy = options.policy === '' ? null : parsePolicy(readJson(at(options.policy), 'The policy', options.policy), `The policy ${options.policy}`);

    const result = evaluate({
      baseline,
      floor,
      policy,
      summaries,
      projects: options.projects,
      tolerance: options.tolerance,
    });
    const passed = result.failures.length === 0;
    const written = passed && options.mode === 'ratchet' && (result.changed || result.countsMissing);

    print(passed ? 'Coverage check passed.' : 'Coverage check FAILED.');
    print('');
    for (const line of formatReport(result.report)) print(line);
    if (result.report.length === 0) print('  No project was measured.');
    print('');
    for (const failure of result.failures) print(`::error::${escapeData(failure)}`);
    if (result.floorFailed) {
      print(
        `${options.baseline} only rises: the ratchet on the default branch raises it after each merge. Lowering a number` +
          ' or removing a project is a decision a reviewer has to agree with, so this stays red until one has.',
      );
    }
    for (const notice of result.notices) print(`::notice::${escapeData(notice)}`);

    if (written) {
      writeJsonAtomic(at(options.baseline), result.next);
      print(
        result.changed
          ? `Wrote the new numbers, and the uncovered counts of every project measured, to ${options.baseline}.`
          : `Wrote the uncovered counts of every project measured to ${options.baseline}; no percentage changed.`,
      );
    } else if (passed && result.changed) {
      print('Coverage changed. Check mode writes nothing: the ratchet on the default branch records it after the merge.');
    } else if (passed) {
      print('No baseline changes.');
    }

    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, stepSummary({ mode: options.mode, ...result }));
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `changed=${written}\n`);
    return passed ? 0 : 1;
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    print(`::error::${escapeData(error.message)}`);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, 'changed=false\n');
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
