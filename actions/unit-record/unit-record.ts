// Keeps each unit's unit.json, and checks on a pull request that it is kept.
// What it does and why is in action.yml's header; this file reads the
// settings, runs the mode, and says what happened. Configured through the
// environment variables that action sets (config.ts).
import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { checkUnits } from './check.ts';
import { InputError, readConfig } from './config.ts';
import { createApi } from './github.ts';
import { checkCheckout, git } from './history.ts';
import { recordUnits, type RecordedUnit } from './record.ts';
import { formatProblem, type Problem } from '../spec-check/check.ts';
import { markdown, tidy } from '../../lib/text.ts';
import { findUnits } from '../../lib/units.ts';

type Config = ReturnType<typeof readConfig>;
type Sleep = (ms: number) => Promise<unknown>;

const ATTEMPTS = 5;
const BOT = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com'];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function defaultBranch(config: Config, cwd: string): string {
  if (config.defaultBranch) return config.defaultBranch;
  const found = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(git(['ls-remote', '--symref', 'origin', 'HEAD'], cwd))?.[1];
  if (!found) throw new InputError('Could not learn the default branch, from the input or from origin.');
  return found;
}

/**
 * Records, commits and pushes. The guard is coverage-ratchet's: only a run on
 * the default branch's own commit may write to it, or a run started on another
 * branch would push that branch's commits along. What happens when the branch
 * moved is not: a coverage number describes one commit, and these records are
 * read from history, so they are read again on the new tip. No other run
 * would write them when what moved the branch was a push by a job, which
 * starts none.
 */
async function recordAndPush(config: Config, { cwd, say, sleep, record }: { cwd: string; say: (text: string) => void; sleep: Sleep; record: () => Promise<RecordedUnit[]> }): Promise<{ results: RecordedUnit[]; pushed: boolean }> {
  const branch = defaultBranch(config, cwd);
  const head = () => git(['rev-parse', 'HEAD'], cwd).trim();
  if (config.ref !== `refs/heads/${branch}` || head() !== config.sha) {
    throw new InputError(`Refusing to push records from ${config.ref || 'an unknown ref'} at ${head().slice(0, 12)}: only a run on ${branch}'s own commit may write to ${branch}.`);
  }
  let results: RecordedUnit[] | null = null;
  let base = '';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    if (results === null) {
      base = head();
      results = await record();
      if (results.length === 0) return { results, pushed: false };
      const files = results.map(({ file }) => file).join('\0');
      const only = ['--pathspec-from-file=-', '--pathspec-file-nul'];
      git(['--literal-pathspecs', 'add', ...only], cwd, { input: files });
      git(['--literal-pathspecs', ...BOT, 'commit', '--quiet', '-m', config.commitMessage, ...only], cwd, { input: files });
    }
    let refusal: string;
    try {
      git(['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], cwd);
      say(`Pushed on attempt ${attempt}.`);
      return { results, pushed: true };
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      refusal = error.message;
    }
    git(['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], cwd);
    const tip = git(['rev-parse', `refs/remotes/origin/${branch}`], cwd).trim();
    if (tip !== base) {
      say(`${branch} moved while this ran; recording again on ${tip.slice(0, 8)}.`);
      git(['checkout', '--quiet', '--detach', tip], cwd);
      results = null;
    } else {
      say(tidy(refusal, 500));
      if (attempt < ATTEMPTS) await sleep(attempt * 5000);
    }
  }
  throw new InputError(
    `Could not push the records after ${ATTEMPTS} attempts. If ${branch} is protected, let GitHub Actions bypass the rule that blocks the push. Nothing is lost: the next run records what this one could not.`,
  );
}

/** Runs the action; returns the exit code. */
export async function main(
  env = process.env,
  { cwd = process.cwd(), log = console.log, sleep = wait, today = new Date().toISOString().slice(0, 10) }: { cwd?: string; log?: (line: string) => void; sleep?: Sleep; today?: string } = {},
): Promise<number> {
  const actions = env.GITHUB_ACTIONS === 'true';
  const say = (text: string) => log(tidy(text, 1000));
  const annotate = (level: 'error' | 'warning' | 'notice', { file, title, text }: Problem) => log(formatProblem({ file: file && path.join(cwd, file), line: 1, title, text: tidy(text, 1000) }, { actions, cwd, level }));
  const output = (values: Record<string, number | boolean>) => {
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''));
  };
  const summarize = (lines: string[]) => {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  };

  try {
    const config = readConfig(env);
    if (!existsSync(path.resolve(cwd, config.root))) throw new InputError(`path "${config.root}" does not exist.`);
    checkCheckout(cwd, { full: config.mode === 'record' });
    const units = () => findUnits(cwd, config);
    const api = createApi(config.api, { sleep });

    if (config.mode === 'record') {
      const record = () => recordUnits({ cwd, units: units(), api, before: config.before, aiAddresses: config.aiAddresses });
      const { results, pushed } = config.push ? await recordAndPush(config, { cwd, say, sleep, record }) : { results: await record(), pushed: false };
      output({ changed: results.length > 0, pushed });
      const told = results.length > 0 ? `${plural(results.length, 'record')} written${pushed ? ' and pushed' : ''}.` : 'Every record is up to date.';
      say(told);
      const rows = results.flatMap(({ file, changes }) => changes.map(({ field, was, now }) => [file, field, was ?? 'blank', now]));
      for (const [file, field, was, now] of rows) say(`- ${file}: ${field} ${was} -> ${now}`);
      summarize(['### Unit records', '', told, '', ...(rows.length > 0 ? ['| Record | Field | Was | Now |', '| --- | --- | --- | --- |', ...rows.map((row) => `| ${row.map((cell) => markdown(cell)).join(' | ')} |`)] : [])]);
      return 0;
    }

    const found = units();
    if (found.length === 0) {
      say('No unit (a folder with a SPEC.md), so there is nothing to check.');
      output({ problems: 0, undecided: 0 });
      return 0;
    }
    const { problems, undecided, allowed, judged } = await checkUnits({ cwd, units: found, api, pull: config.pull!, manifest: config.manifest, defaultBranch: defaultBranch(config, cwd), aiAddresses: config.aiAddresses, today });
    for (const problem of problems) annotate(config.mode === 'report' ? 'warning' : 'error', problem);
    for (const problem of undecided) annotate('warning', problem);
    for (const problem of allowed) annotate('notice', problem);
    const told = [
      `${plural(found.length, 'unit')}, ${plural(problems.length, 'problem')}.`,
      `${plural(judged.candidates, 'unit')} had both code and acceptance tests changed: ${judged.apart} by separate sessions, as their commits say` +
        `${undecided.length > 0 ? `; ${undecided.length} UNDECIDED, which is not a pass` : ''}${allowed.length > 0 ? `; ${allowed.length} allowed by an exception` : ''}.`,
    ];
    for (const line of told) say(line);
    output({ problems: problems.length, undecided: undecided.length });
    summarize(['### Unit records and their writers', '', ...told.map((line) => `${line}\n`), ...[...problems, ...undecided, ...allowed].map(({ title, text }) => `- **${markdown(title)}**: ${markdown(text, 1000)}`)]);
    return problems.length > 0 && config.mode === 'check' ? 1 : 0;
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    annotate('error', { title: 'Unit records', text: error.message });
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
