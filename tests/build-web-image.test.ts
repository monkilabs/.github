// build-web-image: the layer-cache refs it reads and writes, and its checks on
// what the build pushed. The build itself needs Docker and a registry, so it
// is not run here.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { cleanUp, findStep, readAction, runStep } from './harness.ts';

const action = readAction('build-web-image');

afterEach(cleanUp);

/** Parses `name=value` and `name<<DELIM ... DELIM` lines of GITHUB_OUTPUT. */
function outputs(text: string) {
  const result: Record<string, any> = {};
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const heredoc = lines[i].match(/^([\w-]+)<<(\w+)$/);
    if (heredoc) {
      const body: string[] = [];
      for (i++; lines[i] !== heredoc[2]; i++) body.push(lines[i]);
      result[heredoc[1]] = body;
    } else if (lines[i].includes('=')) {
      result[lines[i].slice(0, lines[i].indexOf('='))] = lines[i].slice(lines[i].indexOf('=') + 1);
    }
  }
  return result;
}

describe('build-web-image: Set up Docker Buildx', () => {
  it('leaves the builder to a runner that is thrown away, and removes it from one that is not', () => {
    const buildx = action.runs.steps.find((s) => s.name === 'Set up Docker Buildx')!;
    assert.equal(buildx.with.cleanup, "${{ runner.environment != 'github-hosted' }}");
  });
});

describe('build-web-image: Derive the layer-cache ref', () => {
  const step = findStep(action, 'Derive the layer-cache ref');
  const derive = (scope: string, shared = 'staging') =>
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
    const build = action.runs.steps.find((s) => s.id === 'build')!;
    assert.equal(build.with['cache-to'], 'type=registry,ref=${{ steps.cacheref.outputs.ref }},mode=max');
    assert.equal(build.with['cache-from'], '${{ steps.cacheref.outputs.from }}');
  });
});

describe('build-web-image: the push', () => {
  const build = action.runs.steps.find((s) => s.id === 'build')!;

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
  const verify = (env: NodeJS.ProcessEnv) =>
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

describe('build-web-image: Sign the image (keyless, by digest)', () => {
  const step = findStep(action, 'Sign the image (keyless, by digest)');
  // A cosign that fails its first `failures` calls the way GHCR's lag does
  // (the manifest lookup gets a 404), then signs. Each call and each wait
  // leaves a marker line, so the test counts them without reading messages.
  const fakeCosign = (failures: number) => `#!/bin/bash
n=$(( $(cat "$HOME/calls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$HOME/calls"
echo "FAKE-COSIGN-CALL"
if [ "$n" -le ${failures} ]; then echo "HEAD manifests/$3: unexpected status code 404" >&2; exit 1; fi
echo "signed $3"
`;
  const fakeSleep = '#!/bin/sh\necho "FAKE-SLEEP $1"\n';
  const sign = (failures: number) => {
    const r = runStep(step, {
      env: { REPO: 'ghcr.io/example/app', DIGEST: 'sha256:abc' },
      fakes: { cosign: fakeCosign(failures), sleep: fakeSleep },
    });
    return {
      ...r,
      calls: (r.out.match(/^FAKE-COSIGN-CALL$/gm) ?? []).length,
      waits: [...r.out.matchAll(/^FAKE-SLEEP (\d+)$/gm)].map((m) => Number(m[1])),
    };
  };

  it('signs the digest on the first try when the registry serves it', () => {
    const r = sign(0);
    assert.equal(r.code, 0);
    assert.match(r.out, /signed ghcr\.io\/example\/app@sha256:abc/);
    assert.equal(r.calls, 1);
    assert.deepEqual(r.waits, []);
  });

  it('retries a sign that fails while the registry has not caught up, waiting longer each time', () => {
    const r = sign(3);
    assert.equal(r.code, 0);
    assert.equal(r.calls, 4);
    assert.deepEqual(r.waits, [10, 20, 30]);
    assert.match(r.out, /attempt 3 of 4/);
  });

  it('fails after four attempts, naming the digest', () => {
    const r = sign(4);
    assert.equal(r.code, 1);
    assert.equal(r.calls, 4);
    assert.deepEqual(r.waits, [10, 20, 30]);
    assert.match(r.out, /could not sign ghcr\.io\/example\/app@sha256:abc after 4 attempts/);
  });
});
