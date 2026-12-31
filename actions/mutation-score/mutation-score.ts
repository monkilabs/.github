// The mutation-score action: picks the units, runs the caller's mutation
// command on their code, and reports each unit's score. What it does and why is
// in action.yml's header. Configured through the environment variables that
// action sets; the stage is the first argument.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { scoreUnits, type ScoredUnit } from './report.ts';
import { RunError, selectUnits, type SelectedUnit } from './select.ts';
import { formatProblem, type Problem } from '../spec-check/check.ts';
import { markdown, tidy } from '../../lib/text.ts';
import { fileOf } from '../../lib/units.ts';

/** What the select stage leaves for the run stage. */
interface Plan {
  scope: string;
  total: number;
  selected: SelectedUnit[];
}

/** Where a stage runs, and how it says what it found. */
interface Tools {
  cwd: string;
  say: (text: string) => void;
  warn: (problem: Problem) => void;
  notice: (text: string) => void;
  summarize: (rows: string[]) => void;
  output: (values: Record<string, string | number | boolean>) => void;
}

/** Linux takes no single argument or variable longer than 128 KiB. */
const MAX_VARIABLE = 128 * 1024 - 1024;
/** Survivors listed per unit: a job summary holds 1 MiB. */
const MAX_LISTED = 25;

const words = (value: string | undefined) => (value ?? '').split(/[\s,]+/).filter(Boolean);
const lines = (value: string | undefined) => (value ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Files as one comma-separated list of patterns, the form Stryker's --mutate
 * takes. Any character that means something to a pattern, to the list or to a
 * shell becomes `?`, which matches it, so a file name is only ever a name.
 */
export const asPatterns = (files: string[]) => files.map((file) => file.replace(/[^\p{L}\p{N}_./@+=-]/gu, '?')).join(',');

function select(env: NodeJS.ProcessEnv, { cwd, say, notice, summarize, output }: Tools) {
  const scope = (env.SCOPE ?? '').trim() || 'all';
  if (!['changed', 'all'].includes(scope)) throw new RunError(`scope must be changed or all, got "${scope}".`);
  const exclude = lines(env.EXCLUDE).map((source) => {
    try {
      return new RegExp(source);
    } catch (error) {
      throw new RunError(`exclude has a pattern that is not a regular expression: ${(error as Error).message}`);
    }
  });
  const { total, selected, empty } = selectUnits({
    cwd,
    root: (env.UNIT_PATH ?? '').trim() || '.',
    ignore: words(env.IGNORE),
    scope,
    extensions: words(env.EXTENSIONS),
    exclude,
    manifest: (env.MANIFEST ?? '').trim() || 'manifest.yaml',
  });
  const none = (text: string) => {
    notice(text);
    summarize(['### Mutation score', '', markdown(text, 1000)]);
    output({ run: false, units: 0, plan: '' });
  };
  if (total === 0) return none('Nothing to measure: this repository has no unit (a folder with a SPEC.md).');
  const left = empty.length > 0 ? ` No code to mutate in ${empty.map(({ id }) => id).join(', ')}.` : '';
  if (selected.length === 0) return none(`Nothing to measure: ${scope === 'changed' ? 'no unit with code to mutate changed its code or acceptance tests' : 'no unit has code to mutate'}.${left}`);

  const plan = path.join(mkdtempSync(path.join(env.RUNNER_TEMP || tmpdir(), 'mutation-score-')), 'plan.json');
  writeFileSync(plan, JSON.stringify({ scope, total, selected }));
  say(`${plural(selected.length, 'unit')} of ${total} to measure:${left}`);
  for (const { id, files } of selected) say(`- ${id}: ${plural(files.length, 'file')}`);
  return output({ run: true, units: selected.length, plan });
}

function readPlan(file: string): Plan {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new RunError(`Cannot read the plan "${file}", the select stage's plan output: ${(error as Error).message}`);
  }
}

/** Cut, not rounded: 59.96 must not read as the 60 it missed. */
const percent = (score: number) => `${(Math.floor(score * 10 + 1e-9) / 10).toFixed(1)}%`;

function summary({ scope, total }: Plan, scored: ScoredUnit[], problems: string[]): string[] {
  const table = scored.map((unit) => {
    const { id, risk, score, floor, killed, survived, uncovered } = unit;
    const verdict = score === null ? '**not measured**' : unit.below ? '**below**' : floor === null ? 'no floor' : 'at or above';
    return `| ${markdown(id)} | ${markdown(risk)} | ${score === null ? '' : percent(score)} | ${floor === null ? '' : `${floor}%`} | ${verdict} | ${killed} | ${survived} | ${uncovered} |`;
  });
  const details = scored
    .filter((unit) => unit.survivors.length > 0)
    .flatMap((unit) => {
      const shown = unit.survivors.slice(0, MAX_LISTED);
      return [
        `<details><summary>${markdown(unit.id)}: ${plural(unit.survivors.length, 'survivor')}</summary>`,
        '',
        ...shown.map(({ file, line, mutator, replacement, result }) => `- ${markdown(file)}:${line} ${markdown(mutator, 60)}${replacement === '' ? '' : `: ${markdown(replacement, 120)}`}${result === 'uncovered' ? ' (no test reaches it)' : ''}`),
        ...(unit.survivors.length > shown.length ? [`- and ${unit.survivors.length - shown.length} more, in the report`] : []),
        '',
        '</details>',
        '',
      ];
    });
  return [
    '### Mutation score',
    '',
    `${plural(scored.length, 'unit')} of ${total}, ${scope === 'changed' ? 'the ones this pull request changed' : 'all that have code to mutate'}. Report only: no score fails this check.`,
    '',
    ...(scored.every((unit) => unit.score === null) ? ['**Nothing was measured.**', ''] : []),
    ...(problems.length > 0 ? ['**The run did not measure what it should have:**', '', ...problems.map((text) => `- ${markdown(text, 1000)}`), ''] : []),
    '| Unit | Risk | Score | Floor | | Noticed | Survived | No test reaches |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...table,
    '',
    ...details,
  ];
}

function run(env: NodeJS.ProcessEnv, { cwd, say, warn, summarize, output }: Tools) {
  const plan = readPlan(env.PLAN ?? '');
  const command = env.COMMAND ?? '';
  if (command.trim() === '') throw new RunError('command is empty, so nothing would be measured.');
  const reports = words(env.REPORT_PATHS);
  if (reports.length === 0) throw new RunError('report-path is empty, so there would be nothing to read.');

  const files = plan.selected.flatMap((unit) => unit.files);
  const list = path.join(path.dirname(env.PLAN!), 'files');
  writeFileSync(list, files.map((file) => `${file}\n`).join(''));
  let patterns = asPatterns(files);
  if (Buffer.byteLength(patterns) > MAX_VARIABLE) {
    if (!command.includes('MUTATE_FILES')) throw new RunError(`The names of ${files.length} files do not fit in one variable. Have the command read them from the file $MUTATE_FILES instead of $MUTATE.`);
    patterns = '';
  }
  // A report from an earlier run, or one somebody committed, must not stand in
  // for this one.
  for (const report of reports) rmSync(path.resolve(cwd, report), { force: true });

  say(`Running: ${command}`);
  const { status, signal, error } = spawnSync('bash', ['-eo', 'pipefail', '-c', command], { cwd, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, MUTATE: patterns, MUTATE_FILES: list } });
  const ended = error ? `could not start: ${error.message}` : signal ? `was stopped by ${signal}` : `ended with exit code ${status}`;

  const written = reports.filter((report) => existsSync(path.resolve(cwd, report)));
  if (written.length === 0) throw new RunError(`The command ${ended} and wrote no report at ${reports.join(' or ')}, so nothing was measured. Turn on the tool's JSON report, or correct report-path.`);
  const { scored, tested } = scoreUnits(plan.selected, written, cwd);

  // The floor is news, not a verdict. What fails is a run that says less than
  // it seems to: a green check over nothing measured is worse than none.
  const problems: string[] = [];
  const missing = scored.filter((unit) => unit.score === null);
  const pending = scored.filter((unit) => unit.pending > 0);
  const names = (units: SelectedUnit[]) => units.map(({ id }) => id).join(', ');
  if (pending.length > 0) problems.push(`The report was written before every mutant had been tested: ${names(pending)}.`);
  if (missing.length > 0 && status !== 0) problems.push(`The command ${ended}, and its report has no result for ${names(missing)}.`);
  else if (missing.length === scored.length && tested > 0) problems.push(`The report has ${plural(tested, 'mutant')}, and none in the units this run is about. Does the command pass on $MUTATE?`);
  else for (const unit of missing) warn({ file: fileOf(unit, 'SPEC.md'), title: 'Not measured', text: `${unit.id}: the report has no mutant in its code. That is right for code that only holds types; otherwise the tool did not see it.` });
  if (status !== 0 && problems.length === 0) warn({ title: 'Mutation command', text: `The command ${ended} after it had measured every unit, as a tool does at a threshold of its own. This check only reports, so it passes.` });

  say(`${scored.length - missing.length} of ${plural(scored.length, 'unit')} measured.`);
  for (const unit of scored) {
    const { id, score, floor, risk, below } = unit;
    say(`- ${id} (${risk}): ${score === null ? 'not measured' : `${percent(score)}${floor === null ? ', no floor' : `, floor ${floor}%`}`}`);
    if (below) {
      warn({
        file: fileOf(unit, 'SPEC.md'),
        title: 'Mutation score below the floor',
        text: `${id} scores ${percent(score!)}, and the floor for a ${risk} unit is ${floor}%. ${plural(unit.survivors.length, 'mistake')} in its code would go unnoticed; the job summary lists them. Give each a test, a clearer requirement, or a note that it changes nothing.`,
      });
    }
  }
  summarize(summary(plan, scored, problems));
  output({ measured: scored.length - missing.length, below: scored.filter((unit) => unit.below).length });
  if (problems.length > 0) throw new RunError(problems.join(' '));
}

const STAGES = { select, run };

/** Runs one stage; returns the exit code. */
export function main(stage: string | undefined, env = process.env, { cwd = process.cwd(), log = console.log }: { cwd?: string; log?: (line: string) => void } = {}): number {
  const actions = env.GITHUB_ACTIONS === 'true';
  const annotate = (level: 'error' | 'warning' | 'notice', { file, title, text }: Problem) => log(formatProblem({ file: file && path.join(cwd, file), line: 1, title, text: tidy(text, 1000) }, { actions, cwd, level }));
  const append = (file: string | undefined, text: string) => {
    if (file) appendFileSync(file, text);
  };
  const tools: Tools = {
    cwd,
    say: (text) => log(tidy(text, 1000)),
    warn: (problem) => annotate('warning', problem),
    notice: (text) => annotate('notice', { title: 'Mutation score', text }),
    summarize: (rows) => append(env.GITHUB_STEP_SUMMARY, `${rows.join('\n')}\n`),
    output: (values) => append(env.GITHUB_OUTPUT, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join('')),
  };
  try {
    if (!Object.hasOwn(STAGES, stage ?? '')) throw new RunError(`stage must be ${Object.keys(STAGES).join(' or ')}, got "${stage ?? ''}".`);
    STAGES[stage as keyof typeof STAGES](env, tools);
    return 0;
  } catch (error) {
    if (!(error instanceof RunError)) throw error;
    annotate('error', { title: 'Mutation score', text: error.message });
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.env.STAGE);
}
