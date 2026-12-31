// deploy-convex: the input check, the plane check, and the deploy's timeout and
// retries. The deploy runs with the real `timeout` command against a fake
// `npx` that hangs, fails or succeeds.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { INSTANT_SLEEP, cleanUp, findStep, readAction, runStep, scratchDir } from './harness.ts';

const action = readAction('deploy-convex');

afterEach(cleanUp);

describe('deploy-convex: Deploy Convex functions', () => {
  const step = findStep(action, 'Deploy Convex functions');

  /** `npx convex deploy` as the fake: hangs, fails, or fails once with a gateway error. */
  const FAKE_NPX = [
    '#!/bin/bash',
    'echo "npx $* key=${CONVEX_SELF_HOSTED_ADMIN_KEY-unset} deploykey=${CONVEX_DEPLOY_KEY-unset}" >> "$FAKE_LOG"',
    'case "$FAKE_MODE" in',
    '  hang) exec /bin/sleep 30 ;;',
    '  gateway-once)',
    '    if [ ! -e "$FAKE_LOG.done" ]; then touch "$FAKE_LOG.done"; echo "502 Bad Gateway"; exit 1; fi',
    '    echo "Deployed Convex functions" ;;',
    '  gateway-always) echo "524 <none>"; exit 1 ;;',
    '  schema) echo "Schema validation failed"; exit 1 ;;',
    '  ok) echo "Deployed Convex functions" ;;',
    'esac',
    '',
  ].join('\n');

  function deploy(mode: string, env: NodeJS.ProcessEnv = {}) {
    const log = path.join(scratchDir('convex-deploy-'), 'calls');
    const started = Date.now();
    const r = runStep(step, {
      fakes: { npx: FAKE_NPX, sleep: INSTANT_SLEEP },
      env: {
        CONVEX_SELF_HOSTED_URL: 'https://db.example.com',
        CONVEX_SELF_HOSTED_ADMIN_KEY: 'example-prod|secret',
        CONVEX_DEPLOY_KEY: '',
        ATTEMPT_TIMEOUT_SECS: '1',
        FAKE_MODE: mode,
        FAKE_LOG: log,
        ...env,
      },
    });
    let calls: string[] = [];
    try {
      calls = readFileSync(log, 'utf8').trim().split('\n');
    } catch {
      // never called
    }
    return { ...r, calls, seconds: (Date.now() - started) / 1000 };
  }

  it('runs each attempt under the timeout input, ten minutes by default', () => {
    assert.equal(action.inputs['attempt-timeout-seconds'].default, '600');
    assert.equal(step.env.ATTEMPT_TIMEOUT_SECS, '${{ inputs.attempt-timeout-seconds }}');
    assert.ok(step.run.includes('timeout -k 30 "$ATTEMPT_TIMEOUT_SECS" npx convex deploy'));
  });

  it('deploys once when the push succeeds', () => {
    const r = deploy('ok');
    assert.equal(r.code, 0);
    assert.equal(r.calls.length, 1);
  });

  it('stops a deploy that hangs, says so, and does not retry it', () => {
    const r = deploy('hang');
    assert.ok(r.out.includes('::error::convex deploy was stopped (exit 124, attempt 1): it did not finish within 1s'));
    assert.ok(!r.out.includes('attempt 2/4'));
    assert.equal(r.code, 1);
    assert.ok(r.seconds < 20);
  });

  it('retries a gateway error and succeeds', () => {
    const r = deploy('gateway-once');
    assert.ok(r.out.includes('Transient failure'));
    assert.ok(r.out.includes('::notice::convex deploy succeeded on attempt 2'));
    assert.equal(r.code, 0);
  });

  it('gives up after four gateway errors', () => {
    const r = deploy('gateway-always');
    assert.equal(r.calls.length, 4);
    assert.ok(r.out.includes('::error::convex deploy still failing after 4 attempts'));
    assert.equal(r.code, 1);
  });

  it('does not retry a real failure', () => {
    const r = deploy('schema');
    assert.equal(r.calls.length, 1);
    assert.ok(r.out.includes('failed for a non-transient reason'));
    assert.equal(r.code, 1);
  });

  it('passes the CLI only the auth style in use, never an empty variable', () => {
    const selfHosted = deploy('ok');
    assert.ok(selfHosted.calls[0].endsWith('key=example-prod|secret deploykey=unset'));
    const cloud = deploy('ok', {
      CONVEX_SELF_HOSTED_URL: '',
      CONVEX_SELF_HOSTED_ADMIN_KEY: '',
      CONVEX_DEPLOY_KEY: 'prod:happy-otter-123|secret',
    });
    assert.ok(cloud.calls[0].endsWith('key=unset deploykey=prod:happy-otter-123|secret'));
  });
});

describe('deploy-convex: Check the inputs', () => {
  const step = findStep(action, 'Check the inputs');
  const check = (env: NodeJS.ProcessEnv) =>
    runStep(step, {
      env: {
        CONVEX_DEPLOY_KEY: '',
        CONVEX_SELF_HOSTED_URL: 'https://db.example.com',
        CONVEX_SELF_HOSTED_ADMIN_KEY: 'example-prod|secret',
        ATTEMPT_TIMEOUT_SECS: '600',
        ...env,
      },
    });

  it('accepts a self-hosted pair, or a deploy key alone', () => {
    assert.equal(check({}).code, 0);
    assert.equal(
      check({ CONVEX_SELF_HOSTED_URL: '', CONVEX_SELF_HOSTED_ADMIN_KEY: '', CONVEX_DEPLOY_KEY: 'prod:x|s' }).code,
      0,
    );
  });

  it('refuses both auth styles at once', () => {
    const r = check({ CONVEX_DEPLOY_KEY: 'prod:x|s' });
    assert.equal(r.code, 1);
    assert.ok(r.out.includes('Pass exactly one auth style'));
  });

  for (const [label, env] of [
    ['no credentials', { CONVEX_SELF_HOSTED_URL: '', CONVEX_SELF_HOSTED_ADMIN_KEY: '' }],
    ['half a self-hosted pair', { CONVEX_SELF_HOSTED_ADMIN_KEY: '' }],
  ] as const) {
    it(`refuses ${label}`, () => {
      const r = check(env);
      assert.equal(r.code, 1);
      assert.ok(r.out.includes('::error::No Convex credentials'));
    });
  }

  for (const timeout of ['', '0', '10m', '-1']) {
    it(`refuses the attempt timeout '${timeout}'`, () => {
      const r = check({ ATTEMPT_TIMEOUT_SECS: timeout });
      assert.equal(r.code, 1);
      assert.ok(r.out.includes('attempt-timeout-seconds must be a positive whole number'));
    });
  }
});

describe('deploy-convex: Check the credentials belong to this plane', () => {
  const step = findStep(action, 'Check the credentials belong to this plane');
  const check = (env: NodeJS.ProcessEnv) =>
    runStep(step, {
      env: {
        PLANE: 'staging',
        IMAGE_URL: 'https://db-staging.example.com',
        CONVEX_DEPLOY_KEY: '',
        CONVEX_SELF_HOSTED_URL: 'https://db-staging.example.com',
        CONVEX_SELF_HOSTED_ADMIN_KEY: 'example-staging|secret',
        INSTANCE_NAME: '',
        ...env,
      },
    });

  it('runs only when a plane is given', () => {
    assert.equal(step.if, "inputs.plane != ''");
  });

  it('passes a staging key for the staging backend the image talks to', () => {
    const r = check({});
    assert.equal(r.code, 0);
    assert.ok(r.out.includes("admin key instance 'example-staging' matches https://db-staging.example.com (staging)"));
  });

  it('passes a production key for production', () => {
    const r = check({
      PLANE: 'production',
      IMAGE_URL: 'https://db.example.com',
      CONVEX_SELF_HOSTED_URL: 'https://db.example.com/',
      CONVEX_SELF_HOSTED_ADMIN_KEY: 'example-prod|secret',
    });
    assert.equal(r.code, 0);
  });

  it("refuses production's key on a staging deploy, and never prints the secret half", () => {
    const r = check({ CONVEX_SELF_HOSTED_ADMIN_KEY: 'example-prod|do-not-print' });
    assert.equal(r.code, 1);
    assert.ok(r.out.includes("::error::The admin key is for instance 'example-prod'"));
    assert.ok(!r.out.includes('do-not-print'));
  });

  it("refuses a staging deploy whose URLs are production's", () => {
    const r = check({
      IMAGE_URL: 'https://db.example.com',
      CONVEX_SELF_HOSTED_URL: 'https://db.example.com',
      CONVEX_SELF_HOSTED_ADMIN_KEY: 'example-prod|secret',
    });
    assert.equal(r.code, 1);
    assert.ok(r.out.includes('::error::The staging deploy targets db.example.com, which is the production backend.'));
  });

  it('refuses functions deployed to another backend than the image talks to', () => {
    const r = check({ IMAGE_URL: 'https://db-staging.other.example' });
    assert.equal(r.code, 1);
    assert.ok(r.out.includes('but its functions would deploy to db-staging.example.com'));
  });

  it('refuses an empty image URL and a key without an instance name', () => {
    assert.ok(check({ IMAGE_URL: '' }).out.includes('::error::convex-url is empty'));
    const r = check({ CONVEX_SELF_HOSTED_ADMIN_KEY: 'no-pipe-here' });
    assert.equal(r.code, 1);
    assert.ok(r.out.includes("is not in '<instance-name>|<secret>' form"));
    assert.ok(!r.out.includes('no-pipe-here'));
  });

  it('needs convex-instance-name for a URL outside the naming, and then compares with it', () => {
    const env = {
      IMAGE_URL: 'https://convex.example.com',
      CONVEX_SELF_HOSTED_URL: 'https://convex.example.com',
      CONVEX_SELF_HOSTED_ADMIN_KEY: 'my-instance|secret',
    };
    const r = check(env);
    assert.equal(r.code, 1);
    assert.ok(r.out.includes('Pass convex-instance-name'));
    assert.equal(check({ ...env, INSTANCE_NAME: 'my-instance' }).code, 0);
    assert.equal(check({ ...env, INSTANCE_NAME: 'other' }).code, 1);
  });

  it('checks a Convex Cloud deploy key against the deployment the image talks to', () => {
    const cloud = {
      IMAGE_URL: 'https://happy-otter-123.convex.cloud',
      CONVEX_SELF_HOSTED_URL: '',
      CONVEX_SELF_HOSTED_ADMIN_KEY: '',
    };
    assert.equal(check({ ...cloud, CONVEX_DEPLOY_KEY: 'prod:happy-otter-123|secret' }).code, 0);
    const wrong = check({ ...cloud, CONVEX_DEPLOY_KEY: 'prod:sad-otter-456|secret' });
    assert.equal(wrong.code, 1);
    assert.ok(wrong.out.includes("The deploy key is for deployment 'sad-otter-456'"));
    const preview = check({ ...cloud, CONVEX_DEPLOY_KEY: 'preview:team:project|secret' });
    assert.equal(preview.code, 1);
    assert.ok(preview.out.includes('is not a deploy key for one deployment'));
  });

  it('refuses a plane it does not know', () => {
    const r = check({ PLANE: 'prod' });
    assert.equal(r.code, 1);
    assert.ok(r.out.includes("plane must be 'staging' or 'production'"));
  });
});
