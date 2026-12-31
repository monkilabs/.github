// smoke-check. These run its real steps with a fake `curl` that answers like
// the web app and the Convex backend (or like a login in front of it), and a
// `sleep` that returns at once, so nothing leaves the machine and the retries
// cost no time.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { INSTANT_SLEEP, cleanUp, findStep, readAction, runStep, scratchDir } from './harness.ts';

const action = readAction('smoke-check');

afterEach(cleanUp);

const answer = (value: unknown) => JSON.stringify({ status: 'success', value, logLines: [] });

describe('smoke-check: the deploy actually serves', () => {
  const step = findStep(action, 'Smoke check — the deploy actually serves');

  /**
   * Prints the body set for the URL, or for the query path in `-d`, from the
   * FAKE_* variables, and records each call. An unset body is a failed
   * request. FAKE_QUERY_FAILS fails that many calls of the probe query first.
   */
  const FAKE_CURL = [
    '#!/bin/sh',
    'url=""; data=""',
    'while [ $# -gt 0 ]; do',
    '  case "$1" in',
    '    -d) data="$2"; shift 2 ;;',
    '    -m|-X|-H) shift 2 ;;',
    '    -*) shift ;;',
    '    *) url="$1"; shift ;;',
    '  esac',
    'done',
    'echo "$url $data" >> "$FAKE_LOG"',
    'case "$url" in',
    '  */api/public-health) body="$FAKE_HEALTH" ;;',
    '  */api/query)',
    '    case "$data" in',
    '      *\'"path":"app:version"\'*)',
    '        n=$(grep -c "app:version" "$FAKE_LOG")',
    '        if [ "$n" -le "${FAKE_QUERY_FAILS:-0}" ]; then exit 7; fi',
    '        body="$FAKE_QUERY" ;;',
    '      *\'"path":"settings:isConfigured"\'*) body="$FAKE_CONFIGURED" ;;',
    '      *) body="" ;;',
    '    esac ;;',
    '  *) body="" ;;',
    'esac',
    '[ -n "$body" ] || exit 22',
    'printf "%s" "$body"',
    '',
  ].join('\n');

  function smokeCheck(env = {}) {
    const root = scratchDir('smoke-check-');
    const log = path.join(root, 'calls');
    const r = runStep(step, {
      fakes: { curl: FAKE_CURL, sleep: INSTANT_SLEEP },
      env: {
        SITE_URL: 'https://app.example',
        CONVEX_URL: 'https://db.app.example',
        CONVEX_QUERY: 'app:version',
        CONVEX_CHECKS: '',
        ATTEMPTS: '6',
        DELAY: '10',
        FAKE_HEALTH: '{"status":"ok"}',
        FAKE_QUERY: answer('v1'),
        FAKE_CONFIGURED: '',
        FAKE_LOG: log,
        ...env,
      },
    });
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
    return { ...r, calls };
  }

  const count = (calls: string[], what: string) => calls.filter((call) => call.includes(what)).length;

  it('passes a deploy whose web app and Convex both answer, with no checks listed', () => {
    const r = smokeCheck();
    assert.ok(r.out.includes('smoke check passed'));
    assert.equal(r.code, 0);
    assert.equal(count(r.calls, 'settings:isConfigured'), 0);
  });

  it('fails a deploy whose web app never answers, after six tries', () => {
    const r = smokeCheck({ FAKE_HEALTH: '{"status":"down"}' });
    assert.ok(r.out.includes('::error::web health did not come good after 6 attempts'));
    assert.equal(count(r.calls, '/api/public-health'), 6);
    assert.equal(r.code, 1);
  });

  it('retries a Convex query whose first calls fail, instead of ending the step', () => {
    const r = smokeCheck({ FAKE_QUERY_FAILS: '2' });
    assert.ok(r.out.includes('ok   convex query (attempt 3)'));
    assert.ok(r.out.includes('smoke check passed'));
    assert.equal(r.code, 0);
  });

  it('names a Convex query that never succeeds', () => {
    const r = smokeCheck({ FAKE_QUERY_FAILS: '99' });
    assert.ok(r.out.includes('::error::convex query never succeeded: https://db.app.example/api/query'));
    assert.equal(count(r.calls, 'app:version'), 6);
    assert.equal(r.code, 1);
  });

  it('skips the Convex probe when no backend is given', () => {
    const r = smokeCheck({ CONVEX_URL: '', CONVEX_QUERY: '' });
    assert.ok(r.out.includes('no Convex probe configured'));
    assert.equal(count(r.calls, '/api/query'), 0);
    assert.equal(r.code, 0);
  });

  it('tries as often as attempts says', () => {
    const r = smokeCheck({ FAKE_HEALTH: '', ATTEMPTS: '2' });
    assert.ok(r.out.includes('did not come good after 2 attempts'));
    assert.equal(count(r.calls, '/api/public-health'), 2);
  });

  // Over Linux's 64 KiB pipe buffer, which is where `printf | grep -q` could
  // die of SIGPIPE, and under its 128 KiB limit on one environment string,
  // which the fake curl reads the body from: a larger body fails to start the
  // step at all. The old pipe only breaks with GNU grep, which CI's runner
  // has; a grep that reads all its input first passes either way.
  it('matches a health body larger than a pipe buffer', () => {
    const r = smokeCheck({ FAKE_HEALTH: `{"status":"ok","pad":"${'x'.repeat(100000)}"}` });
    assert.ok(r.out.includes('ok   web health (attempt 1)'));
    assert.equal(r.code, 0);
  });

  describe('the Convex checks', () => {
    const checks = 'settings:isConfigured';

    it('pass when every listed query answers true', () => {
      const r = smokeCheck({ CONVEX_CHECKS: `${checks}\n`, FAKE_CONFIGURED: answer(true) });
      assert.ok(r.out.includes(`ok   ${checks}`));
      assert.equal(r.code, 0);
    });

    it('fail the deploy at once, naming the query, when one answers false', () => {
      const r = smokeCheck({ CONVEX_CHECKS: checks, FAKE_CONFIGURED: answer(false) });
      assert.ok(r.out.includes(`::error::${checks} answered false`));
      assert.ok(!r.out.includes('smoke check passed'));
      assert.equal(r.code, 1);
      // A definite answer: asking again would not change it.
      assert.equal(count(r.calls, checks), 1);
    });

    for (const [label, configured] of [
      ['answers an error (the function is not deployed)', '{"status":"error","errorMessage":"Could not find public function"}'],
      ['never answers', ''],
      ['answers something other than true', answer('true')],
    ]) {
      it(`fail the deploy when the query ${label}`, () => {
        const r = smokeCheck({ CONVEX_CHECKS: checks, FAKE_CONFIGURED: configured });
        assert.ok(r.out.includes(`::error::${checks}`));
        assert.equal(r.code, 1);
      });
    }

    it('run even when the web app failed, so one run names every problem', () => {
      const r = smokeCheck({ FAKE_HEALTH: '', CONVEX_CHECKS: checks, FAKE_CONFIGURED: answer(false) });
      assert.ok(r.out.includes('::error::web health did not come good'));
      assert.ok(r.out.includes(`::error::${checks} answered false`));
      assert.equal(r.code, 1);
    });
  });
});

describe("smoke-check: Convex SITE_URL is the website's origin", () => {
  const step = findStep(action, "Smoke check: Convex SITE_URL is the website's origin");
  const LOGIN = 'https://team.cloudflareaccess.com/cdn-cgi/access/login/db-staging.app.example';

  /**
   * Handles `curl -sS -m 20 -o FILE -w '%{http_code} %{redirect_url}' ... URL`:
   * writes FAKE_BODY to FILE and prints FAKE_STATUS (and the login URL on a
   * redirect). An empty FAKE_STATUS is a connection that never got an answer.
   */
  const FAKE_CURL = [
    '#!/bin/sh',
    'url=""; data=""; out=""',
    'while [ $# -gt 0 ]; do',
    '  case "$1" in',
    '    -d) data="$2"; shift 2 ;;',
    '    -o) out="$2"; shift 2 ;;',
    '    -m|-X|-H|-w) shift 2 ;;',
    '    -*) shift ;;',
    '    *) url="$1"; shift ;;',
    '  esac',
    'done',
    'echo "$url $data" >> "$FAKE_LOG"',
    'if [ -z "$FAKE_STATUS" ]; then echo "curl: (28) Operation timed out" >&2; printf "000 "; exit 28; fi',
    'printf "%s" "$FAKE_BODY" > "$out"',
    'case "$FAKE_STATUS" in',
    `  3??) printf "%s %s" "$FAKE_STATUS" "${LOGIN}" ;;`,
    '  *) printf "%s " "$FAKE_STATUS" ;;',
    'esac',
    '',
  ].join('\n');

  function check({ site = 'https://staging.app.example/', status = '200', body }: { site?: string; status?: string; body: string }) {
    const dir = scratchDir('smoke-site-url-');
    const log = path.join(dir, 'calls');
    const tmp = path.join(dir, 'tmp');
    mkdirSync(tmp);
    const r = runStep(step, {
      fakes: { curl: FAKE_CURL, sleep: INSTANT_SLEEP },
      env: {
        RUNNER_TEMP: tmp,
        WEBSITE_URL: site,
        CONVEX_URL: 'https://db-staging.app.example',
        SITE_URL_QUERY: 'deployment:siteUrl',
        ATTEMPTS: '6',
        DELAY: '10',
        FAKE_STATUS: status,
        FAKE_BODY: body,
        FAKE_LOG: log,
      },
    });
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
    return { ...r, calls, leftovers: readdirSync(tmp) };
  }

  it('runs only when a query is named, and compares with the site-url input', () => {
    assert.equal(step.if, "inputs.site-url-query != ''");
    assert.equal(step.env.WEBSITE_URL, '${{ inputs.site-url }}');
  });

  it('passes when Convex mails links to the origin the website is built for', () => {
    const r = check({ body: answer('https://staging.app.example') });
    assert.ok(r.out.includes('ok   Convex SITE_URL matches the website (https://staging.app.example)'));
    assert.equal(r.code, 0);
  });

  it('compares scheme and host without case, and keeps no temporary file', () => {
    const r = check({ site: 'https://Staging.App.example/', body: answer('HTTPS://staging.app.EXAMPLE') });
    assert.ok(r.out.includes('ok   Convex SITE_URL matches the website'));
    assert.equal(r.code, 0);
    assert.deepEqual(r.leftovers, []);
  });

  it('still tells paths apart, which are case-sensitive', () => {
    const r = check({ site: 'https://app.example/App', body: answer('https://app.example/app') });
    assert.ok(r.out.includes('::error::Convex SITE_URL is https://app.example/app, but the website is https://app.example/App.'));
    assert.equal(r.code, 1);
    assert.deepEqual(r.leftovers, []);
  });

  it('reads nothing from the website, which may sit behind a login', () => {
    const r = check({ body: answer('https://staging.app.example') });
    assert.deepEqual(r.calls, [
      'https://db-staging.app.example/api/query {"path":"deployment:siteUrl","args":{},"format":"json"}',
    ]);
  });

  it("fails when staging Convex carries production's SITE_URL, naming both", () => {
    const r = check({ body: answer('https://app.example') });
    assert.ok(r.out.includes('::error::Convex SITE_URL is https://app.example, but the website is https://staging.app.example.'));
    assert.equal(r.code, 1);
  });

  it('fails when SITE_URL is unset or malformed on Convex (the query answers null)', () => {
    const r = check({ body: answer(null) });
    assert.ok(r.out.includes('::error::SITE_URL is unset or not an http(s) URL on https://db-staging.app.example'));
    assert.equal(r.code, 1);
  });

  it('fails at once, naming the login, when a redirect answers instead of Convex', () => {
    const r = check({ status: '302', body: '' });
    assert.ok(r.out.includes(`::error::https://db-staging.app.example/api/query answered HTTP 302 (to ${LOGIN}): it is behind a login`));
    assert.ok(!r.out.includes('never answered'));
    assert.equal(r.calls.length, 1);
    assert.equal(r.code, 1);
  });

  for (const [label, status, body] of [
    ['is not deployed (Convex answers an error)', '200', JSON.stringify({ status: 'error', errorMessage: 'Could not find public function' })],
    ['answers an error page', '502', '<html>Bad gateway</html>'],
    ['never answers', '', ''],
  ]) {
    it(`fails after six tries when the query ${label}`, () => {
      const r = check({ status, body });
      assert.ok(r.out.includes('::error::deployment:siteUrl never answered'));
      assert.equal(r.calls.length, 6);
      assert.equal(r.code, 1);
    });
  }

  it('fails, without calling Convex, when the website URL is empty', () => {
    const r = check({ site: '  ', body: answer('https://app.example') });
    assert.ok(r.out.includes('::error::site-url is empty'));
    assert.deepEqual(r.calls, []);
    assert.equal(r.code, 1);
  });
});

describe('smoke-check: Check the inputs', () => {
  const step = findStep(action, 'Check the inputs');
  const check = (env: NodeJS.ProcessEnv) =>
    runStep(step, {
      env: {
        SITE_URL: 'https://app.example',
        CONVEX_URL: 'https://db.app.example',
        CONVEX_QUERY: 'app:version',
        CONVEX_CHECKS: '',
        SITE_URL_QUERY: '',
        ATTEMPTS: '6',
        DELAY: '10',
        ...env,
      },
    });

  it('accepts a web app with a backend, or without one', () => {
    assert.equal(check({}).code, 0);
    assert.equal(check({ CONVEX_URL: '', CONVEX_QUERY: '' }).code, 0);
    assert.equal(check({ CONVEX_CHECKS: 'a:b\nc:d', SITE_URL_QUERY: 'e:f' }).code, 0);
  });

  for (const [label, env, message] of [
    ['an empty site-url', { SITE_URL: ' ' }, 'site-url is empty'],
    ['a backend URL without a query', { CONVEX_QUERY: '' }, 'convex-url and convex-query go together'],
    ['a query without a backend URL', { CONVEX_URL: '' }, 'convex-url and convex-query go together'],
    ['checks without a backend', { CONVEX_URL: '', CONVEX_QUERY: '', CONVEX_CHECKS: 'a:b' }, 'need convex-url and convex-query'],
    ['a SITE_URL query without a backend', { CONVEX_URL: '', CONVEX_QUERY: '', SITE_URL_QUERY: 'a:b' }, 'need convex-url and convex-query'],
    ['zero attempts', { ATTEMPTS: '0' }, 'attempts must be a positive whole number'],
    ['a delay that is not a number', { DELAY: '10s' }, 'delay must be a whole number'],
  ] as const) {
    it(`refuses ${label}`, () => {
      const r = check(env);
      assert.equal(r.code, 1);
      assert.ok(r.out.includes(message), r.out);
    });
  }
});
