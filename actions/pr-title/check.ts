// Fails a pull request that would put a subject on the default branch without
// a conventional-commit type; why and when is in action.yml's header. Runs
// locally too:
//
//   PR_TITLE='fix: …' PR_COMMIT_SUBJECTS="$(git log --no-merges --format=%s origin/main..)" node check.ts
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_TYPES = ['feat', 'fix', 'docs', 'chore', 'refactor', 'perf', 'test', 'ci', 'build', 'revert'];

/** The commits the action reads: one page of GitHub's API. */
const MAX_COMMITS = 100;

// GitHub reads %, CR and LF in a workflow command. A title is untrusted text.
const escapeData = (text: string) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** The types to accept: words of lowercase letters, so none can change the pattern. */
export function readTypes(raw: string | undefined): string[] {
  const types = (raw ?? '').split(/[\s,]+/).filter(Boolean);
  const odd = types.find((type) => !/^[a-z]+$/.test(type));
  if (odd !== undefined) throw new Error(`types must be lowercase words, got "${odd}".`);
  return types.length > 0 ? types : DEFAULT_TYPES;
}

/** One message for each subject that does not start with `type(scope)!: `. */
export function findProblems({ title, subjects, types }: { title: string; subjects: string[]; types: string[] }): string[] {
  // An optional (scope) with no spaces or parentheses, an optional `!` for a
  // breaking change, then ": " and a description.
  const conventional = new RegExp(`^(?:${types.join('|')})(?:\\([^()\\s]+\\))?!?: \\S`);
  const problems: string[] = [];
  const check = (what: string, subject: string) => {
    if (subject.trim() === '') problems.push(`${what} is empty.`);
    else if (!conventional.test(subject)) problems.push(`${what} "${subject}" does not start with a conventional-commit type.`);
  };
  check('The pull request title', title);
  for (const subject of subjects) check('A commit subject', subject);
  return problems;
}

/** Runs the check as the action does; returns the exit code. */
export function main(env = process.env, log: (line: string) => void = console.log): number {
  let types: string[];
  try {
    types = readTypes(env.TYPES);
  } catch (error) {
    log(`::error title=Conventional title::${escapeData((error as Error).message)}`);
    return 1;
  }
  const subjects = (env.PR_COMMIT_SUBJECTS ?? '').split('\n').filter((subject) => subject.trim() !== '');
  const commits = Number(env.PR_COMMITS || subjects.length);
  if (subjects.length > 0 && commits > MAX_COMMITS) {
    log(`::notice title=Conventional title::This pull request has ${commits} commits; the first ${MAX_COMMITS} were checked.`);
  }

  const problems = findProblems({ title: env.PR_TITLE ?? '', subjects, types });
  for (const problem of problems) log(`::error title=Conventional title::${escapeData(problem)}`);
  if (problems.length > 0) {
    log(
      [
        '',
        `Start each with one of: ${types.join(', ')}. A scope and a "!" for a breaking change are optional:`,
        '  fix(auth): a person can sign in after a password reset',
        '  feat: gift cards',
        '  refactor(billing)!: one table holds every plan',
        ...(subjects.length > 0
          ? ['A rebase merge or a merge commit puts every commit subject on the default branch, so reword the commits too', '(git rebase -i, "reword"), or squash them into one.']
          : []),
        "GitHub's Revert button writes 'Revert \"…\"' as the title: change it to 'revert: …'.",
      ].join('\n'),
    );
    return 1;
  }
  log(`Conventional title. ${subjects.length} commit subject(s) checked.`);
  return 0;
}

// Resolved, because Node resolves this module's own path: reached through a
// symlink, the two would differ, and the check would pass having read nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
