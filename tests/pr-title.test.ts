// pr-title. The script's rules are tested directly, and the action's step runs
// for real with a fake `gh` that answers with the commit subjects set for it.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, cleanUp, findStep, readAction, runStep, scratchDir } from './harness.ts';
import { DEFAULT_TYPES, findProblems, main, readTypes } from '../actions/pr-title/check.ts';

afterEach(cleanUp);

const problemsOf = (title: string, subjects: string[] = []) => findProblems({ title, subjects, types: DEFAULT_TYPES });

describe('pr-title: what counts as conventional', () => {
  for (const title of ['feat: gift cards', 'fix(auth): sign in works', 'refactor(api)!: one table', 'chore!: drop Node 20', 'fix(ABC-123): a title']) {
    it(`accepts "${title}"`, () => assert.deepEqual(problemsOf(title), []));
  }

  for (const title of ['Add gift cards', 'feature: gift cards', 'Feat: gift cards', 'feat:gift cards', 'feat: ', 'feat (api): x', 'feat(a b): x', 'Revert "feat: x"', '', '  ']) {
    it(`refuses "${title}"`, () => assert.equal(problemsOf(title).length, 1));
  }

  it('checks every commit subject beside the title', () => {
    const problems = problemsOf('feat: x', ['fix: a', 'wip', 'test: b', 'typo']);
    assert.equal(problems.length, 2);
    assert.match(problems[0], /commit subject "wip"/);
  });
});

describe('pr-title: the accepted types', () => {
  it('falls back to the usual ten', () => assert.deepEqual(readTypes(' '), DEFAULT_TYPES));
  it('takes words separated by spaces, commas or lines', () => assert.deepEqual(readTypes('feat, fix\nstyle'), ['feat', 'fix', 'style']));
  it('refuses a type that would change the pattern', () => assert.throws(() => readTypes('feat .*'), /lowercase words/));

  it('fails the run on such a type, rather than accept every title', () => {
    const lines: string[] = [];
    assert.equal(main({ PR_TITLE: 'anything', TYPES: '.*' }, (line) => lines.push(line)), 1);
    assert.match(lines[0], /^::error /);
  });
});

describe('pr-title: untrusted text', () => {
  it('keeps a title with a line break inside its one annotation', () => {
    const lines: string[] = [];
    main({ PR_TITLE: 'x\n::warning::made up' }, (line) => lines.push(line));
    assert.equal(lines.filter((line) => line.startsWith('::')).length, 1);
    assert.match(lines[0], /x%0A::warning::made up/);
  });
});

describe('pr-title: the step', () => {
  const step = findStep(readAction('pr-title'), 'Check the title and the commit subjects');
  const FAKE_GH = '#!/bin/sh\n[ -z "$FAKE_GH_FAILS" ] || exit 1\necho "$*" >> "$RUNNER_TEMP/gh-calls"\nprintf "%s" "$FAKE_SUBJECTS"\n';
  const check = (env: NodeJS.ProcessEnv, cwd?: string) =>
    runStep(step, {
      cwd,
      fakes: { gh: FAKE_GH },
      env: {
        GITHUB_ACTION_PATH: path.join(REPO_ROOT, 'actions/pr-title'),
        GITHUB_REPOSITORY: 'owner/repo',
        PR_NUMBER: '7',
        PR_TITLE: 'feat: x',
        PR_COMMITS: '1',
        TYPES: '',
        CHECK_COMMITS: 'true',
        FAKE_SUBJECTS: 'feat: x',
        ...env,
      },
    });

  it('passes a conventional title and commits', () => {
    const r = check({});
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /1 commit subject/);
  });

  it('fails on a commit subject alone', () => assert.equal(check({ FAKE_SUBJECTS: 'feat: x\nwip' }).code, 1));

  it('leaves the commits alone when told to', () => {
    const r = check({ CHECK_COMMITS: 'false', FAKE_GH_FAILS: '1' });
    assert.equal(r.code, 0, r.out);
  });

  it('fails when GitHub does not answer, rather than check nothing', () => assert.notEqual(check({ FAKE_GH_FAILS: '1' }).code, 0));
  it('fails outside a pull request', () => assert.equal(check({ PR_NUMBER: '' }).code, 1));
  it('refuses a check-commits it does not know', () => assert.equal(check({ CHECK_COMMITS: 'yes' }).code, 1));

  describe("with check-commits: git", () => {
    /** A checkout as GitHub makes it: the merge of the pull request's commits into the base. */
    function checkout(...subjects: string[]) {
      const cwd = scratchDir('pr-title-git-');
      const env = { PATH: process.env.PATH, HOME: cwd, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com' };
      const git = (...args: string[]) => execFileSync('git', args, { cwd, env });
      const commit = (subject: string) => git('commit', '-q', '--allow-empty', '-m', subject);
      git('init', '-q', '-b', 'main');
      commit('Before these rules');
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      git('checkout', '-q', '-b', 'change');
      subjects.forEach(commit);
      git('checkout', '-q', 'main');
      git('merge', '-q', '--no-ff', '-m', 'Merge change into main', 'change');
      return cwd;
    }
    const read = (cwd: string, env: NodeJS.ProcessEnv = {}) => check({ CHECK_COMMITS: 'git', BASE_REF: 'main', FAKE_GH_FAILS: '1', PR_COMMITS: '140', ...env }, cwd);

    it('reads the subjects the pull request adds, without the API and without the merge', () => {
      const r = read(checkout('feat: x', 'fix: y'));
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /2 commit subject/);
      assert.doesNotMatch(r.out, /::notice/);
    });
    it('fails on one of them', () => assert.match(read(checkout('feat: x', 'wip')).out, /commit subject "wip"/));
    it('fails when the base is not in the checkout, rather than check nothing', () => assert.notEqual(read(checkout('feat: x'), { BASE_REF: 'gone' }).code, 0));
  });

  it('still checks when the action is reached through a symlink', () => {
    const link = path.join(scratchDir('pr-title-'), 'action');
    symlinkSync(path.join(REPO_ROOT, 'actions/pr-title'), link);
    assert.equal(check({ GITHUB_ACTION_PATH: link, PR_TITLE: 'Add gift cards' }).code, 1);
  });

  it('runs nothing that a title holds', () => {
    const r = check({ PR_TITLE: 'feat: $(touch pwned) `touch pwned`', FAKE_SUBJECTS: 'fix: $(exit 9)' });
    assert.equal(r.code, 0, r.out);
  });

  it('says when it read only the first hundred commits', () => assert.match(check({ PR_COMMITS: '140' }).out, /::notice .*140 commits/));
});
