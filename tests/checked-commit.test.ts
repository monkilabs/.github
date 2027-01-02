// checked-commit. The action's step runs for real with a fake `gh` that hands
// out refs; record-pass.sh, the hook's half, runs inside a real `git push` to
// a repository on disk.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { REPO_ROOT, cleanUp, findStep, readAction, runStep, scratchDir } from './harness.ts';

afterEach(cleanUp);

const COMMIT = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

describe('checked-commit: the question CI asks', () => {
  const step = findStep(readAction('checked-commit'), 'Read the note of the pre-push hook');

  /** Answers `gh api … --jq` by running the real filter over FAKE_REFS, as gh does. */
  const FAKE_GH = [
    '#!/bin/sh',
    '[ -z "$FAKE_GH_FAILS" ] || exit 1',
    'echo "$2" >> "$RUNNER_TEMP/asked"',
    'printf "%s" "$FAKE_REFS" | jq -r "$4"',
  ].join('\n');

  function ask(refs: Record<string, string>, env: NodeJS.ProcessEnv = {}) {
    const summary = path.join(scratchDir('summary-'), 'summary.md');
    writeFileSync(summary, '');
    const r = runStep(step, {
      fakes: { gh: FAKE_GH },
      env: {
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_STEP_SUMMARY: summary,
        BRANCH: 'fix/one',
        COMMIT,
        FAKE_REFS: JSON.stringify(Object.entries(refs).map(([name, sha]) => ({ ref: `refs/checked/${name}`, object: { sha } }))),
        ...env,
      },
    });
    assert.equal(r.code, 0, r.out);
    return r.output.trim();
  }

  it('says yes for a note that names exactly this commit', () => assert.equal(ask({ 'fix/one': COMMIT }), 'passed=true'));
  it('says no without a note', () => assert.equal(ask({}), 'passed=false'));
  it('says no for a note about an earlier commit', () => assert.equal(ask({ 'fix/one': OTHER }), 'passed=false'));
  it("says no when only a longer branch name's note names it", () => assert.equal(ask({ 'fix/one-more': COMMIT }), 'passed=false'));
  it('finds its own note among longer names', () => assert.equal(ask({ 'fix/one-more': OTHER, 'fix/one': COMMIT }), 'passed=true'));
  it('says no, and does not fail, when GitHub does not answer', () => assert.equal(ask({ 'fix/one': COMMIT }, { FAKE_GH_FAILS: '1' }), 'passed=false'));
  it('says no outside a pull request', () => assert.equal(ask({ 'fix/one': COMMIT }, { BRANCH: '', COMMIT: '' }), 'passed=false'));
  it('runs nothing that a branch name holds', () => {
    const name = 'x$(exit${IFS}9)`touch${IFS}pwned`"';
    assert.equal(ask({ [name]: COMMIT }, { BRANCH: name }), 'passed=true');
  });
});

describe("checked-commit: the hook's half", () => {
  /** A clone whose pre-push hook runs `checks` between the two calls, and its remote. */
  function repository(checks = 'true') {
    const root = scratchDir('checked-commit-');
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com',
    };
    const remote = path.join(root, 'remote.git');
    const clone = path.join(root, 'clone');
    execFileSync('git', ['init', '-q', '--bare', remote], { env });
    execFileSync('git', ['init', '-q', '-b', 'main', clone], { env });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: clone, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const hooks = path.join(clone, '.githooks');
    mkdirSync(hooks);
    copyFileSync(path.join(REPO_ROOT, 'actions/checked-commit/record-pass.sh'), path.join(hooks, 'record-pass.sh'));
    writeFileSync(
      path.join(hooks, 'pre-push'),
      `#!/bin/bash\nset -euo pipefail\n. "$(dirname "$0")/record-pass.sh"\nread_pushed_refs\n${checks}\nrecord_pass "$1"\n`,
    );
    chmodSync(path.join(hooks, 'pre-push'), 0o755);
    git('remote', 'add', 'origin', remote);
    git('config', 'core.hooksPath', '.githooks');
    const commit = (file: string) => {
      writeFileSync(path.join(clone, file), file);
      git('add', '-A');
      git('commit', '-qm', `add ${file}`);
      return git('rev-parse', 'HEAD');
    };
    const notes = () =>
      Object.fromEntries(
        execFileSync('git', ['--git-dir', remote, 'for-each-ref', '--format=%(refname:lstrip=2) %(objectname)', 'refs/checked'], { env, encoding: 'utf8' })
          .split('\n').filter(Boolean).map((line) => line.split(' ') as [string, string]),
      );
    const push = (...args: string[]) => spawnSync('git', ['push', '-q', 'origin', ...args], { cwd: clone, env, encoding: 'utf8' });
    commit('first');
    git('checkout', '-qb', 'fix/one');
    return { clone, env, git, commit, notes, push };
  }

  it('notes the pushed commit, and moves the note with the next push', () => {
    const r = repository();
    const first = r.commit('a');
    assert.equal(r.push('fix/one').status, 0);
    assert.deepEqual(r.notes(), { 'fix/one': first });
    const second = r.commit('b');
    assert.equal(r.push('fix/one').status, 0);
    assert.deepEqual(r.notes(), { 'fix/one': second });
  });

  it('notes the name the branch has on the remote', () => {
    const r = repository();
    const sha = r.commit('a');
    r.push('fix/one:refs/heads/other');
    assert.deepEqual(r.notes(), { other: sha });
  });

  it('notes nothing when a check fails, and the push fails as before', () => {
    const r = repository('false');
    assert.notEqual(r.push('fix/one').status, 0);
    assert.deepEqual(r.notes(), {});
  });

  it('notes nothing when files are not committed, before or during the checks', () => {
    for (const checks of ['true', 'echo x > made-by-a-check']) {
      const r = repository(checks);
      if (checks === 'true') writeFileSync(path.join(r.clone, 'forgotten'), 'x');
      const pushed = r.push('fix/one');
      assert.equal(pushed.status, 0, pushed.stderr);
      assert.deepEqual(r.notes(), {});
      assert.match(`${pushed.stdout}${pushed.stderr}`, /CI runs these checks again/);
    }
  });

  /** Commits a lockfile and writes npm's own record of what is installed, which Git ignores. */
  function withPackages(r: ReturnType<typeof repository>, locked: object, installed?: object) {
    writeFileSync(path.join(r.clone, '.gitignore'), 'node_modules/\n');
    writeFileSync(path.join(r.clone, 'package-lock.json'), JSON.stringify({ packages: { '': { name: 'app' }, 'packages/ui': { version: '0.0.1' }, ...locked } }));
    if (installed) {
      mkdirSync(path.join(r.clone, 'node_modules'));
      writeFileSync(path.join(r.clone, 'node_modules/.package-lock.json'), JSON.stringify({ packages: installed }));
    }
    return r.commit('a');
  }
  const LEFT = { version: '1.3.0', integrity: 'sha512-left' };

  it('notes the commit when the installed packages are the lockfile\'s', () => {
    const r = repository();
    const link = { resolved: 'packages/ui', link: true };
    const sha = withPackages(
      r,
      // One for another platform is never installed here, and a workspace is a link.
      { 'node_modules/left': LEFT, 'node_modules/only-linux': { version: '1.0.0', optional: true }, 'node_modules/ui': link },
      { 'node_modules/left': LEFT, 'node_modules/ui': link },
    );
    assert.equal(r.push('fix/one').status, 0);
    assert.deepEqual(r.notes(), { 'fix/one': sha });
  });

  it('notes nothing when the checks ran with other packages than the lockfile\'s', () => {
    const cases: [string, object | undefined][] = [
      ['an older version', { 'node_modules/left': { version: '1.2.9', integrity: 'sha512-old' } }],
      ['the same version, other content', { 'node_modules/left': { ...LEFT, integrity: 'sha512-other' } }],
      ['one is missing', {}],
      ['one too many', { 'node_modules/left': LEFT, 'node_modules/gone': { version: '1.0.0' } }],
      ['nothing is installed', undefined],
    ];
    for (const [name, installed] of cases) {
      const r = repository();
      withPackages(r, { 'node_modules/left': LEFT }, installed);
      const pushed = r.push('fix/one');
      assert.equal(pushed.status, 0, `${name}: ${pushed.stderr}`);
      assert.deepEqual(r.notes(), {}, name);
      assert.match(`${pushed.stdout}${pushed.stderr}`, /run npm ci/, name);
    }
  });

  it('notes nothing for a push that skips the hook, or for a commit that is not checked out', () => {
    const r = repository();
    r.commit('a');
    r.push('--no-verify', 'fix/one');
    r.push('main');
    assert.deepEqual(r.notes(), {});
  });

  it('pushes nothing when the hook is started by hand', () => {
    const r = repository();
    r.commit('a');
    const hook = spawnSync('bash', ['.githooks/pre-push', 'origin'], { cwd: r.clone, env: r.env, input: '', encoding: 'utf8' });
    assert.equal(hook.status, 0, hook.stderr);
    assert.deepEqual(r.notes(), {});
  });

  it('removes the notes of branches the remote no longer has, and keeps the others', () => {
    const r = repository();
    r.push('fix/one');
    r.git('checkout', '-qb', 'fix/two');
    const two = r.commit('b');
    r.push('fix/two');
    r.push('--no-verify', '--delete', 'fix/one');
    r.git('checkout', '-qb', 'fix/three');
    const three = r.commit('c');
    r.push('fix/three');
    assert.deepEqual(r.notes(), { 'fix/two': two, 'fix/three': three });
  });

  it('lets the push through when the note cannot be pushed', () => {
    const r = repository('git config remote.origin.pushurl /nowhere');
    r.commit('a');
    const pushed = r.push('fix/one');
    assert.equal(pushed.status, 0, pushed.stderr);
    assert.match(`${pushed.stdout}${pushed.stderr}`, /could not be pushed/);
  });
});
