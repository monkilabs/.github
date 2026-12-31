// deploy-dokku's pull retry. These run its real "Deploy by digest" step with a
// fake `ssh` that answers each call with a scripted dokku reply, so the retry
// decision is tested as written.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { INSTANT_SLEEP, cleanUp, findStep, readAction, runStep, scratchDir } from './harness.ts';

const action = readAction('deploy-dokku');
const step = findStep(action, 'Deploy by digest');

const IMAGE = 'ghcr.io/example/app@sha256:a5f4ee7558610b7884605fb5ff05caadca7936a19963871c7de6dca3c8a47def';
const APP = 'app-web';

/** Replies with reply.<n> and exits rc.<n> on the n-th call; any later call succeeds. */
const FAKE_SSH = [
  '#!/bin/sh',
  'echo "$*" >> "$FAKE_DIR/calls"',
  'n=$(wc -l < "$FAKE_DIR/calls" | tr -d " ")',
  '[ -f "$FAKE_DIR/reply.$n" ] || exit 0',
  'cat "$FAKE_DIR/reply.$n"',
  'exit "$(cat "$FAKE_DIR/rc.$n")"',
  '',
].join('\n');

const pullFailed = (why: string) =>
  ['-----> Pulling image', `${IMAGE}: Pulling from example/app`, why, ` !     Failed to pull image: ${IMAGE}`, ''].join('\n');

// Another app's deploy on the node pruned images while this pull ran, and the
// prune deleted the pull's containerd lease.
const LEASE_GONE = pullFailed('lease does not exist: not found');
// Two pulls of images that share layers.
const LAYER_RACE = pullFailed(
  'failed commit on ref "layer-sha256:0a1b": commit failed: rename /var/lib/docker/ingest/0a1b/data /var/lib/docker/blobs/sha256/0a1b: no such file or directory',
);
const UNAUTHORIZED = pullFailed('Error response from daemon: Head "https://ghcr.io/v2/example/app/manifests/sha256:a5f4": unauthorized');
const NO_CHANGES = 'remote: -----> Cleaning up...\n !     No changes detected, skipping git commit\n';

function deploy(replies: { out: string; rc: number }[], { accessId = '' } = {}) {
  const runnerTemp = scratchDir('deploy-dokku-');
  mkdirSync(path.join(runnerTemp, 'dokku-ssh'));
  const fakeDir = path.join(runnerTemp, 'fake');
  mkdirSync(fakeDir);
  replies.forEach(({ out, rc }, i) => {
    writeFileSync(path.join(fakeDir, `reply.${i + 1}`), out);
    writeFileSync(path.join(fakeDir, `rc.${i + 1}`), String(rc));
  });
  const r = runStep(step, {
    env: {
      IMAGE,
      APP,
      HOST: 'node.example',
      ACCESS_ID: accessId,
      ACCESS_SECRET: '',
      RUNNER_TEMP: runnerTemp,
      FAKE_DIR: fakeDir,
    },
    fakes: { ssh: FAKE_SSH, sleep: INSTANT_SLEEP },
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(path.join(fakeDir, 'calls'), 'utf8').trim().split('\n');
  } catch {
    // no call at all is an outcome the tests assert on
  }
  const config = readFileSync(path.join(runnerTemp, 'dokku-ssh', 'config'), 'utf8');
  return { ...r, calls, config };
}

afterEach(cleanUp);

describe('deploy-dokku: Deploy by digest', () => {
  it('deploys at once when the pull succeeds', () => {
    const r = deploy([]);
    assert.equal(r.code, 0);
    assert.equal(r.calls.length, 1);
    assert.ok(r.calls[0].endsWith(`target -- git:from-image ${APP} ${IMAGE}`));
    assert.match(r.out, new RegExp(`deployed ${APP} <- `));
  });

  it('retries a pull whose lease another deploy pruned, and deploys', () => {
    const r = deploy([{ out: LEASE_GONE, rc: 1 }]);
    assert.equal(r.code, 0);
    assert.equal(r.calls.length, 2);
    assert.ok(r.calls.every((c) => c.endsWith(`target -- git:from-image ${APP} ${IMAGE}`)));
    assert.ok(r.out.includes('attempt 1 of 3'));
    assert.ok(r.out.includes(`deployed ${APP} <- ${IMAGE}`));
  });

  it('still retries the shared-layer pull race', () => {
    const r = deploy([{ out: LAYER_RACE, rc: 1 }]);
    assert.equal(r.code, 0);
    assert.equal(r.calls.length, 2);
    assert.ok(r.out.includes(`deployed ${APP} <- ${IMAGE}`));
  });

  it('gives up after three lost leases, and never falls back to ps:rebuild', () => {
    const r = deploy([
      { out: LEASE_GONE, rc: 1 },
      { out: LEASE_GONE, rc: 1 },
      { out: LEASE_GONE, rc: 1 },
    ]);
    assert.equal(r.code, 1);
    assert.equal(r.calls.length, 3);
    assert.ok(r.calls.every((c) => c.includes('git:from-image')));
    assert.ok(r.out.includes('Refusing to ps:rebuild'));
    assert.ok(!r.out.includes(`deployed ${APP}`));
  });

  it('fails an unauthorized pull at once, without a retry or ps:rebuild', () => {
    const r = deploy([{ out: UNAUTHORIZED, rc: 1 }]);
    assert.equal(r.code, 1);
    assert.equal(r.calls.length, 1);
    assert.ok(!r.out.includes('retrying'));
    assert.ok(r.out.includes('Refusing to ps:rebuild'));
  });

  it('rebuilds only an image already committed ("No changes detected")', () => {
    const r = deploy([{ out: NO_CHANGES, rc: 1 }]);
    assert.equal(r.code, 0);
    assert.equal(r.calls.length, 2);
    assert.ok(r.calls[1].endsWith(`target -- ps:rebuild ${APP}`));
    assert.ok(r.out.includes(`${APP} rebuilt from the committed image`));
  });

  it('connects as dokku with the pinned host key, and through the tunnel only when asked', () => {
    const direct = deploy([]);
    assert.match(direct.config, /^ {2}User dokku$/m);
    assert.match(direct.config, /^ {2}StrictHostKeyChecking yes$/m);
    assert.match(direct.config, /^ {2}ServerAliveInterval 15$/m);
    assert.doesNotMatch(direct.config, /ProxyCommand/);
    const tunnel = deploy([], { accessId: 'id.access' });
    assert.match(tunnel.config, /^ {2}ProxyCommand .*\/cloudflared access ssh --hostname %h$/m);
  });
});

describe('deploy-dokku: Verify the image signature', () => {
  const verify = findStep(action, 'Verify the image signature');

  it('refuses an image named by tag, before cosign runs', () => {
    const r = runStep(verify, {
      env: { IMAGE: 'ghcr.io/example/app:production', IDENTITY: '^x$', ISSUER: 'https://issuer.example' },
      fakes: { cosign: '#!/bin/sh\necho cosign-ran\n' },
    });
    assert.equal(r.code, 1);
    assert.ok(r.out.includes('is not digest-pinned'));
    assert.ok(!r.out.includes('cosign-ran'));
  });

  it('fails when cosign rejects the signature', () => {
    const r = runStep(verify, {
      env: { IMAGE, IDENTITY: '^x$', ISSUER: 'https://issuer.example' },
      fakes: { cosign: '#!/bin/sh\necho "no matching signatures" >&2\nexit 1\n' },
    });
    assert.equal(r.code, 1);
    assert.ok(!r.out.includes('signature verified'));
  });
});
