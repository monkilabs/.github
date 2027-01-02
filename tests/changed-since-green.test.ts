// changed-since-green. The action's step runs for real, with a fake `gh` that
// answers the two questions it asks and applies its real filters.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { cleanUp, findStep, readAction, runStep, scratchDir } from './harness.ts';

afterEach(cleanUp);

const LAST = 'a'.repeat(40);
const NOW = 'b'.repeat(40);
const step = findStep(readAction('changed-since-green'), 'Compare with the last successful run');

const FAKE_GH = [
  '#!/bin/sh',
  'echo "$*" >> "$RUNNER_TEMP/asked"',
  'for last in "$@"; do :; done', // the filter is the last argument
  'case "$*" in',
  '  *"/actions/workflows/daily.yml/runs"*) [ "$FAIL" != runs ] || exit 1; printf "%s" "$RUNS" | jq -r "$last" ;;',
  '  *"/compare/"*) [ "$FAIL" != compare ] || exit 1; printf "%s" "$COMPARE" | jq -r "$last" ;;',
  '  *) echo "unexpected: $*" >&2; exit 2 ;;',
  'esac',
].join('\n');

function ask({ runs = [LAST], files = [], status = 'ahead', ignore = '^$', env = {} }: { runs?: string[]; files?: string[]; status?: string; ignore?: string; env?: NodeJS.ProcessEnv }) {
  const summary = path.join(scratchDir('summary-'), 'summary.md');
  writeFileSync(summary, '');
  const r = runStep(step, {
    fakes: { gh: FAKE_GH },
    env: {
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_WORKFLOW_REF: 'owner/repo/.github/workflows/daily.yml@refs/heads/main',
      GITHUB_SHA: NOW,
      GITHUB_STEP_SUMMARY: summary,
      EVENT: 'schedule',
      BRANCH: 'main',
      IGNORE: ignore,
      FAIL: '',
      RUNS: JSON.stringify({ workflow_runs: runs.map((head_sha) => ({ head_sha })) }),
      COMPARE: JSON.stringify({ status, files: files.map((filename) => ({ filename })) }),
      ...env,
    },
  });
  assert.equal(r.code, 0, r.out);
  return r.output.trim();
}

describe('changed-since-green', () => {
  it('says yes when a file that counts changed', () => assert.equal(ask({ files: ['src/a.ts'] }), 'changed=true'));
  it('says no when the branch is where the last run passed', () => assert.equal(ask({ env: { GITHUB_SHA: LAST } }), 'changed=false'));
  it('says no when every changed file is ignored', () =>
    assert.equal(ask({ files: ['docs/a.md', 'baseline.json'], ignore: '\\.md$|^baseline\\.json$' }), 'changed=false'));
  it('says yes when one of them is not', () =>
    assert.equal(ask({ files: ['docs/a.md', 'src/baseline.json'], ignore: '\\.md$|^baseline\\.json$' }), 'changed=true'));
  it('says yes before the first success', () => assert.equal(ask({ runs: [] }), 'changed=true'));
  it('says yes for a run started by hand', () => assert.equal(ask({ env: { EVENT: 'workflow_dispatch', GITHUB_SHA: LAST } }), 'changed=true'));
  it('says yes when the branch was rewritten', () => assert.equal(ask({ status: 'diverged' }), 'changed=true'));
  it('says yes when the list of files is cut off', () =>
    assert.equal(ask({ files: Array.from({ length: 300 }, (_, i) => `docs/${i}.md`), ignore: '\\.md$' }), 'changed=true'));
  for (const fail of ['runs', 'compare']) {
    it(`says yes when GitHub does not answer about the ${fail}`, () => assert.equal(ask({ env: { FAIL: fail } }), 'changed=true'));
  }
});
