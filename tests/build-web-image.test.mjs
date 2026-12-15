// build-web-image: the layer-cache refs it reads and writes, and its checks on
// what the build pushed. The build itself needs Docker and a registry, so it
// is not run here.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { cleanUp, findStep, readAction, runStep } from './harness.mjs';

const action = readAction('build-web-image');

afterEach(cleanUp);

/** Parses `name=value` and `name<<DELIM ... DELIM` lines of GITHUB_OUTPUT. */
function outputs(text) {
  const result = {};
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const heredoc = lines[i].match(/^([\w-]+)<<(\w+)$/);
    if (heredoc) {
      const body = [];
      for (i++; lines[i] !== heredoc[2]; i++) body.push(lines[i]);
      result[heredoc[1]] = body;
    } else if (lines[i].includes('=')) {
      result[lines[i].slice(0, lines[i].indexOf('='))] = lines[i].slice(lines[i].indexOf('=') + 1);
    }
  }
  return result;
}

describe('build-web-image: Derive the layer-cache ref', () => {
  const step = findStep(action, 'Derive the layer-cache ref');
  const derive = (scope, shared = 'staging') =>
    outputs(
      runStep(step, {
        env: { PLATFORM: 'linux/amd64', IMAGE_REPO: 'ghcr.io/example/app', SCOPE: scope, SHARED_SCOPE: shared },
      }).output,
    );

  it('gives the shared scope its own ref, listed once', () => {
    const o = derive('staging');
    assert.equal(o.ref, 'ghcr.io/example/app:buildcache-staging-linux-amd64');
    assert.deepEqual(o.from, ['type=registry,ref=ghcr.io/example/app:buildcache-staging-linux-amd64']);
  });

  it("lets another scope read the shared scope's layers, and write only its own", () => {
    const o = derive('production');
    assert.equal(o.ref, 'ghcr.io/example/app:buildcache-production-linux-amd64');
    assert.deepEqual(o.from, [
      'type=registry,ref=ghcr.io/example/app:buildcache-production-linux-amd64',
      'type=registry,ref=ghcr.io/example/app:buildcache-staging-linux-amd64',
    ]);
  });

  it('reads only its own scope when no scope is shared', () => {
    assert.deepEqual(derive('production', '').from, ['type=registry,ref=ghcr.io/example/app:buildcache-production-linux-amd64']);
  });

  it('writes the ref it derived, with every layer', () => {
    const build = action.runs.steps.find((s) => s.id === 'build');
    assert.equal(build.with['cache-to'], 'type=registry,ref=${{ steps.cacheref.outputs.ref }},mode=max');
    assert.equal(build.with['cache-from'], '${{ steps.cacheref.outputs.from }}');
  });
});

describe('build-web-image: the push', () => {
  const build = action.runs.steps.find((s) => s.id === 'build');

  it('builds by default what an Nx web app builds, as before the inputs existed', () => {
    assert.equal(action.inputs.file.default, './apps/web/Dockerfile');
    assert.equal(action.inputs.context.default, '.');
    assert.equal(action.inputs.platform.default, 'linux/amd64');
    assert.equal(action.inputs['shared-cache-scope'].default, 'staging');
    assert.equal(action.inputs.sign.default, 'true');
  });

  it('pushes a plain image manifest, so the digest signed is the digest deployed', () => {
    assert.equal(build.with.push, true);
    assert.equal(build.with.provenance, false);
    assert.equal(build.with['build-args'], '${{ inputs.build-args }}');
  });

  it('fails a build that produced no digest', () => {
    const r = runStep(findStep(action, 'Check the build produced a digest'), { env: { DIGEST: '', PLATFORM: 'linux/amd64' } });
    assert.equal(r.code, 1);
    assert.ok(r.out.includes('build produced no digest'));
  });
});

describe('build-web-image: Verify the pushed architecture', () => {
  const step = findStep(action, 'Verify the pushed architecture');
  /** `docker buildx imagetools inspect`: FAKE_RAW for --raw, FAKE_ARCH for --format. */
  const FAKE_DOCKER = [
    '#!/bin/sh',
    'case "$*" in',
    '  *--raw*) printf "%s" "$FAKE_RAW" ;;',
    '  *--format*) printf "%s" "$FAKE_ARCH" ;;',
    'esac',
    '',
  ].join('\n');
  const verify = (env) =>
    runStep(step, {
      fakes: { docker: FAKE_DOCKER },
      env: { REPO: 'ghcr.io/example/app', DIGEST: 'sha256:abc', PLATFORM: 'linux/amd64', ...env },
    });
  const manifest = JSON.stringify({ schemaVersion: 2, config: { digest: 'sha256:c' } });

  it('passes a single-platform image of the expected architecture', () => {
    const r = verify({ FAKE_RAW: manifest, FAKE_ARCH: 'amd64' });
    assert.equal(r.code, 0);
    assert.ok(r.out.includes('architectures: amd64 (expected amd64)'));
  });

  it('fails an image of another architecture', () => {
    const r = verify({ FAKE_RAW: manifest, FAKE_ARCH: 'arm64' });
    assert.equal(r.code, 1);
    assert.ok(r.out.includes('pushed image is not amd64'));
  });

  it('reads an index by its entries, ignoring attestation entries', () => {
    const index = JSON.stringify({
      manifests: [{ platform: { architecture: 'amd64' } }, { platform: { architecture: 'unknown' } }],
    });
    assert.equal(verify({ FAKE_RAW: index }).code, 0);
  });

  it('warns, and does not fail, when the architecture cannot be read', () => {
    const r = verify({ FAKE_RAW: manifest, FAKE_ARCH: '' });
    assert.equal(r.code, 0);
    assert.ok(r.out.includes('::warning::Could not determine the pushed architecture'));
  });
});
