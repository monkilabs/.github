// secret-scan.yml's CLI install. These run its real step with a fake `curl`
// that serves a stand-in release tarball, so nothing leaves the machine.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { cleanUp, findJobStep, readWorkflow, runStep, scratchDir } from './harness.ts';

const workflow = readWorkflow('secret-scan.yml');

afterEach(cleanUp);

describe('secret-scan: the title check in the same job', () => {
  const steps = workflow.jobs.scan.steps;
  const title = steps.find((step) => step.uses?.startsWith('monkilabs/.github/actions/pr-title@'));

  it('is off unless the caller asks, and reads the commits from the checkout', () => {
    const inputs = (workflow.on ?? workflow.true).workflow_call.inputs;
    assert.equal(inputs['check-title'].default, false);
    assert.equal(title?.with['check-commits'], 'git');
    assert.match(title?.if, /inputs\.check-title && inputs\.mode == 'pr'/);
  });

  // A bad title must not hide a leaked secret, nor the other way round.
  it('comes after the scan and runs whatever the scan found', () => {
    assert.equal(steps.at(-1), title);
    assert.match(title?.if, /!cancelled\(\)/);
  });

  it('asks for no permission a caller of the scan alone does not grant', () => {
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.equal(workflow.jobs.scan.permissions, undefined);
  });
});

describe('secret-scan: the Infisical CLI comes from its release, checked', () => {
  const step = findJobStep(workflow, 'scan', 'Install the Infisical CLI (pinned)');

  /** Copies FAKE_TARBALL to the -o path and logs the URL; FAKE_CURL_FAIL fails it, as curl -f does. */
  const FAKE_CURL = [
    '#!/bin/sh',
    'out=""; url=""',
    'while [ $# -gt 0 ]; do',
    '  case "$1" in',
    '    -o) out="$2"; shift 2 ;;',
    '    --retry|--max-time) shift 2 ;;',
    '    -*) shift ;;',
    '    *) url="$1"; shift ;;',
    '  esac',
    'done',
    'echo "$url" >> "$FAKE_LOG"',
    '[ -n "$FAKE_CURL_FAIL" ] && exit 22',
    'cp "$FAKE_TARBALL" "$out"',
  ].join('\n');

  /** A tarball laid out like the release's, whose `infisical` prints a version. */
  function fixture() {
    const root = scratchDir('infisical-release-');
    const content = path.join(root, 'content');
    mkdirSync(content);
    writeFileSync(path.join(content, 'infisical'), '#!/bin/sh\necho "infisical version 0.43.129"\n');
    chmodSync(path.join(content, 'infisical'), 0o755);
    writeFileSync(path.join(content, 'README.md'), 'not the binary\n');
    const tarball = path.join(root, 'cli.tar.gz');
    execFileSync('tar', ['-czf', tarball, '-C', content, 'infisical', 'README.md']);
    const sha256 = createHash('sha256').update(readFileSync(tarball)).digest('hex');
    return { root, tarball, sha256 };
  }

  function run(env: NodeJS.ProcessEnv, fakeEnv: NodeJS.ProcessEnv = {}) {
    const { root, tarball, sha256 } = fixture();
    const log = path.join(root, 'curl.log');
    const githubPath = path.join(root, 'github-path');
    writeFileSync(log, '');
    writeFileSync(githubPath, '');
    const runnerTemp = scratchDir('runner-temp-');
    const r = runStep(step, {
      fakes: { curl: FAKE_CURL },
      env: {
        VERSION: '0.43.129',
        SHA256: sha256,
        RUNNER_ARCH: 'X64',
        RUNNER_TEMP: runnerTemp,
        GITHUB_PATH: githubPath,
        FAKE_LOG: log,
        FAKE_TARBALL: tarball,
        ...fakeEnv,
        ...env,
      },
    });
    return {
      ...r,
      urls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
      path: readFileSync(githubPath, 'utf8'),
      binary: path.join(runnerTemp, 'infisical-cli', 'infisical'),
    };
  }

  it('downloads the pinned release from GitHub, runs it, and puts it on PATH', () => {
    const r = run({});
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.urls, [
      'https://github.com/Infisical/cli/releases/download/v0.43.129/cli_0.43.129_linux_amd64.tar.gz',
    ]);
    assert.match(r.out, /infisical version 0\.43\.129/);
    assert.equal(r.path.trim(), path.dirname(r.binary));
    assert.ok(existsSync(r.binary));
  });

  it('refuses a tarball whose checksum is not the pinned one, and installs nothing', () => {
    const r = run({ SHA256: '0'.repeat(64) });
    assert.notEqual(r.code, 0);
    assert.match(r.out, /not the pinned 0{64}/);
    assert.match(r.out, /needs its infisical-sha256 too/);
    assert.equal(r.path, '');
    assert.ok(!existsSync(r.binary));
  });

  it('stops on a failed download', () => {
    const r = run({}, { FAKE_CURL_FAIL: '1' });
    assert.notEqual(r.code, 0);
    assert.equal(r.path, '');
  });

  it('stops before downloading on a runner the checksum is not for', () => {
    const r = run({ RUNNER_ARCH: 'ARM64' });
    assert.notEqual(r.code, 0);
    assert.match(r.out, /checksum is for linux_amd64, and this runner is ARM64/);
    assert.deepEqual(r.urls, []);
  });

  it('pins a checksum next to the version, as a 64-character SHA-256', () => {
    // PyYAML (the harness's fallback when yq is missing) reads YAML 1.1, where `on` is the boolean true.
    const inputs = (workflow.on ?? workflow.true).workflow_call.inputs;
    assert.match(inputs['infisical-version'].default, /^\d+\.\d+\.\d+$/);
    assert.match(inputs['infisical-sha256'].default, /^[0-9a-f]{64}$/);
  });
});
