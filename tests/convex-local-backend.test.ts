// convex-local-backend. backend.ts runs for real against a fake backend
// binary (a Node script that answers like the real one: keygen, a health
// route and the environment API), a fake `npx` for the push, and a local
// HTTP server standing in for version.convex.dev and the GitHub release. No
// Convex binary or CLI runs and nothing leaves the machine.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createPublicKey, createSign, createVerify, randomInt } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, before, after, describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  STEP_INPUTS,
  binaryPath,
  checkNoOtherDeployment,
  convexAuthKeys,
  extractZipEntry,
  parseEnvLines,
  platformTarget,
  readInputs,
} from '../actions/convex-local-backend/backend.ts';
import { REPO_ROOT, cleanUp, findStep, readAction, runStep, scratchDir } from './harness.ts';

const SCRIPT = path.join(REPO_ROOT, 'actions', 'convex-local-backend', 'backend.ts');
const action = readAction('convex-local-backend');
const VERSION = 'precompiled-2026-12-17-abc1234';

/** Processes a test started and must stop: backends left running by design. */
const strays: number[] = [];
afterEach(() => {
  for (const pid of strays.splice(0)) {
    // Never 0 or negative-one: that would signal this whole process group.
    if (!(pid > 1)) continue;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  cleanUp();
});

/**
 * The fake backend. `--help` runs; `keygen admin-key` prints `<name>|<hash of
 * the secret>`; anything else serves /instance_name and the environment API
 * on --port, as FAKE_BACKEND_MODE says: ok, exit (dies at once), hang (never
 * listens), other (answers another instance's name). It records its calls in
 * FAKE_BACKEND_LOG, never the instance secret, and the environment it was
 * given in FAKE_BACKEND_ENV, which the fake push reads back.
 */
const FAKE_BACKEND = `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
const log = (line) => fs.appendFileSync(process.env.FAKE_BACKEND_LOG, line + '\\n');
const opt = (name) => args[args.indexOf(name) + 1];
if (args[0] === '--help') {
  process.exit(process.env.FAKE_BACKEND_BROKEN === '1' ? 1 : 0);
} else if (args[0] === 'keygen') {
  const secret = opt('--instance-secret');
  log('keygen ' + opt('--instance-name') + ' secret-length=' + secret.length);
  process.stdout.write(opt('--instance-name') + '|' + require('crypto').createHash('sha256').update(secret).digest('hex') + '\\n');
} else {
  log('pid ' + process.pid);
  log('serve ' + args.filter((a) => a !== opt('--instance-secret')).join(' ') + ' tz=' + (process.env.TZ ?? 'unset'));
  const mode = process.env.FAKE_BACKEND_MODE || 'ok';
  if (mode === 'exit') {
    console.log('panic: fake backend died');
    process.exit(3);
  } else if (mode === 'hang') {
    setInterval(() => {}, 1000);
  } else {
    const name = mode === 'other' ? 'someone-else' : opt('--instance-name');
    require('http').createServer((req, res) => {
      if (req.url === '/instance_name') return res.end(name);
      if (req.url === '/api/update_environment_variables') {
        let body = '';
        req.on('data', (d) => (body += d));
        req.on('end', () => {
          log('env auth=' + req.headers.authorization + ' names=' + JSON.parse(body).changes.map((c) => c.name).join(','));
          fs.writeFileSync(process.env.FAKE_BACKEND_ENV, body);
          if (process.env.FAKE_ENV_STATUS) {
            res.statusCode = Number(process.env.FAKE_ENV_STATUS);
            return res.end('refused');
          }
          res.end('{}');
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    }).listen(Number(opt('--port')), opt('--interface'));
  }
}
`;

/**
 * \`npx convex deploy|logs\`: records its arguments, the deployment variables
 * it inherited, the env file it was given, and what the backend's
 * environment held at that moment. FAKE_PUSH: ok, fail or hang.
 */
const FAKE_NPX = [
  '#!/bin/sh',
  'echo "npx $* tz=${TZ-unset} deploykey=${CONVEX_DEPLOY_KEY-unset} selfhosted=${CONVEX_SELF_HOSTED_URL-unset}" >> "$FAKE_NPX_LOG"',
  'case "$1 $2" in',
  '  "convex deploy")',
  '    shift 2',
  '    while [ $# -gt 0 ]; do',
  '      if [ "$1" = --env-file ]; then echo "env-file:"; cat "$2"; fi',
  '      shift',
  '    done >> "$FAKE_NPX_LOG"',
  '    echo "backend env at push: $(cat "$FAKE_BACKEND_ENV" 2>/dev/null || echo none)" >> "$FAKE_NPX_LOG"',
  '    case "$FAKE_PUSH" in',
  '      fail) echo "✖ bundling failed"; exit 1 ;;',
  '      hang) exec /bin/sleep 30 ;;',
  '    esac',
  '    echo "✔ Deployed Convex functions" ;;',
  '  "convex logs") echo "Watching logs"; exit 0 ;;',
  'esac',
  '',
].join('\n');

/** A one-member zip, as Convex's release assets are. */
function zip(name: string, data: Buffer, { method = 8 } = {}): Buffer {
  const body = method === 8 ? zlib.deflateRawSync(data) : data;
  const crc = zlib.crc32(data);
  const nameBytes = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(0x031e, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE((0o100755 << 16) >>> 0, 38);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + nameBytes.length, 12);
  end.writeUInt32LE(30 + nameBytes.length + body.length, 16);
  return Buffer.concat([local, nameBytes, body, central, nameBytes, end]);
}

/**
 * Stands in for version.convex.dev and the release: each path answers from
 * its queue of responses, the last one repeating. A response is a status, a
 * Buffer or object (200), or 'truncated' (a body that stops halfway).
 */
const server: { routes: Record<string, (number | string | object)[]>; hits: string[] } = { routes: {}, hits: [] };
let baseUrl: string;
let http: Server;
before(async () => {
  http = createHttpServer((req, res) => {
    server.hits.push(req.url!);
    const queue = server.routes[req.url!] ?? [404];
    const answer = queue.length > 1 ? queue.shift()! : queue[0];
    if (typeof answer === 'number') {
      res.statusCode = answer;
      return res.end(`status ${answer}`);
    }
    if (answer === 'truncated') {
      res.setHeader('content-length', '1000');
      res.write(Buffer.alloc(10));
      return res.socket!.destroy();
    }
    const body = Buffer.isBuffer(answer) ? answer : Buffer.from(JSON.stringify(answer));
    res.setHeader('content-length', String(body.length));
    res.end(body);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
after(() => http.close());

const ASSET = `/${VERSION}/convex-local-backend-${platformTarget()}.zip`;

/**
 * Two free ports in a row, for the backend and its site proxy. They are looked
 * for below the range the system hands out on its own (from 32768 on Linux,
 * from 49152 on macOS): another test's server or connection could take one from
 * there before the backend does.
 */
async function freePort(): Promise<number> {
  for (;;) {
    const port = 20000 + 2 * randomInt(6000);
    if ((await free(port)) && (await free(port + 1))) return port;
  }
}

function free(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

/** A runner's directories, with the fakes in place: the binary in the cache unless `cached` is false. */
function runner({ cached = true } = {}) {
  const root = scratchDir('convex-backend-');
  for (const dir of ['bin', 'home', 'temp', 'work']) mkdirSync(path.join(root, dir));
  writeFileSync(path.join(root, 'bin', 'npx'), FAKE_NPX);
  chmodSync(path.join(root, 'bin', 'npx'), 0o755);
  const binary = binaryPath(VERSION, path.join(root, 'home'));
  if (cached) {
    mkdirSync(path.dirname(binary), { recursive: true });
    writeFileSync(binary, FAKE_BACKEND, { mode: 0o755 });
  }
  for (const file of ['output', 'env', 'summary', 'backend.log', 'npx.log']) writeFileSync(path.join(root, file), '');
  return { root, binary };
}

/** The defaults of action.yml, as its steps pass them. */
const DEFAULTS = {
  VERSION: '',
  PORT: '3210',
  INSTANCE_NAME: 'e2e',
  BACKEND_ENV: '',
  AUTH_KEYS: 'false',
  PUSH: 'true',
  TYPECHECK: 'disable',
  PUSH_TIMEOUT: '300',
  READY_TIMEOUT: '120',
  ATTEMPTS: '3',
  RETRY_SECONDS: '0',
  EXPORT_ENV: 'true',
  URL_ENV: '',
  SITE_URL_ENV: '',
  FUNCTION_LOGS: 'false',
};

/** What a subcommand did, and what it wrote to the runner's files. */
interface Ran {
  code: number | null;
  out: string;
  outputs: Record<string, string>;
  env: string;
  summary: string;
  backend: string;
  npx: string;
}

/** Runs one subcommand of backend.ts as its step does, asynchronously: the test's HTTP server must keep answering. */
function run(command: string, { root, binary }: ReturnType<typeof runner>, env: NodeJS.ProcessEnv = {}): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, command], {
      cwd: path.join(root, 'work'),
      env: {
        PATH: `${path.join(root, 'bin')}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: path.join(root, 'home'),
        RUNNER_TEMP: path.join(root, 'temp'),
        GITHUB_OUTPUT: path.join(root, 'output'),
        GITHUB_ENV: path.join(root, 'env'),
        GITHUB_STEP_SUMMARY: path.join(root, 'summary'),
        FAKE_BACKEND_LOG: path.join(root, 'backend.log'),
        FAKE_BACKEND_ENV: path.join(root, 'backend-env.json'),
        FAKE_NPX_LOG: path.join(root, 'npx.log'),
        VERSION_URL: `${baseUrl}/v1/local_backend_version`,
        DOWNLOAD_BASE_URL: baseUrl,
        RESOLVED_VERSION: VERSION,
        BINARY: binary,
        ...DEFAULTS,
        ...env,
      },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => {
      const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
      const outputs = Object.fromEntries(read('output').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      for (const key of ['pid', 'function-logs-pid']) if (outputs[key]) strays.push(Number(outputs[key]));
      for (const line of read('backend.log').split('\n')) if (line.startsWith('pid ')) strays.push(Number(line.slice(4)));
      resolve({ code, out, outputs, env: read('env'), summary: read('summary'), backend: read('backend.log'), npx: read('npx.log') });
    });
  });
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const backendPid = (r: Ran) => Number(/^pid (\d+)$/m.exec(r.backend)?.[1]);

describe('convex-local-backend: inputs', () => {
  it('maps this machine to a release asset, and refuses one Convex ships none for', () => {
    assert.equal(platformTarget('linux', 'arm64'), 'aarch64-unknown-linux-gnu');
    assert.equal(platformTarget('linux', 'x64'), 'x86_64-unknown-linux-gnu');
    assert.equal(platformTarget('darwin', 'arm64'), 'aarch64-apple-darwin');
    assert.equal(platformTarget('win32', 'x64'), null);
  });

  it('reads NAME=value lines, and names a bad line without printing it', () => {
    assert.deepEqual(parseEnvLines('A=1\r\n\nSITE_URL=http://localhost:3000?x=y\n', 'the env input'), [
      { name: 'A', value: '1' },
      { name: 'SITE_URL', value: 'http://localhost:3000?x=y' },
    ]);
    assert.throws(() => parseEnvLines('A=1\nnot a line with s3cret', 'the env input'), (e: Error) => e.message === 'Line 2 of the env input is not NAME=value.');
  });

  for (const [what, env, message] of [
    ['a version in another shape', { VERSION: 'latest' }, /version must look like precompiled-/],
    ['the last port, whose next one does not exist', { PORT: '65535' }, /port must be a whole number from 1024 to 65534/],
    ['a privileged port', { PORT: '80' }, /port must be/],
    ['an instance name with capitals', { INSTANCE_NAME: 'E2E' }, /instance-name must be lowercase/],
    ['a flag that is not true or false', { AUTH_KEYS: 'yes' }, /convex-auth-keys must be 'true' or 'false'/],
    ['an unknown typecheck mode', { TYPECHECK: 'off' }, /typecheck must be 'enable', 'try', 'disable'/],
    ['a url-env name that is not a variable', { URL_ENV: 'NEXT_PUBLIC_CONVEX_URL a-b' }, /url-env has 'a-b'/],
    ['no attempts', { ATTEMPTS: '0' }, /attempts must be a whole number from 1 to 10/],
  ] as const) {
    it(`refuses ${what}`, () => {
      assert.throws(() => readInputs({ ...DEFAULTS, ...env }), message);
    });
  }

  it('accepts the defaults of action.yml', () => {
    const inputs = readInputs(DEFAULTS);
    assert.equal(inputs.port, 3210);
    assert.equal(inputs.exportEnv, true);
    assert.deepEqual(inputs.urlEnv, []);
  });

  // Each step passes only what its subcommand reads; a missing one would fail
  // the step at run time with "must be a whole number ... got ''".
  for (const step of action.runs.steps.filter((s) => s.run?.includes('backend.ts'))) {
    const command = /backend\.ts" (\w+)$/.exec(step.run)![1];
    it(`passes "${step.name}" every input that \`${command}\` reads`, () => {
      const env: NodeJS.ProcessEnv = {};
      for (const [name, value] of Object.entries(step.env)) {
        const input = /^\$\{\{ inputs\.([a-z-]+) \}\}$/.exec(value)?.[1];
        if (input) env[name] = action.inputs[input].default;
      }
      assert.doesNotThrow(() => readInputs(env, STEP_INPUTS[command]));
    });
  }
});

describe('convex-local-backend: unpacking the release asset', () => {
  const data = Buffer.from('#!/bin/sh\necho backend\n'.repeat(500));

  for (const method of [8, 0]) {
    it(`unpacks a ${method === 8 ? 'deflated' : 'stored'} member, executable`, async () => {
      const dir = scratchDir('zip-');
      writeFileSync(path.join(dir, 'a.zip'), zip('convex-local-backend', data, { method }));
      await extractZipEntry(path.join(dir, 'a.zip'), 'convex-local-backend', path.join(dir, 'out'));
      assert.deepEqual(readFileSync(path.join(dir, 'out')), data);
      assert.equal(statSync(path.join(dir, 'out')).mode & 0o111, 0o111);
    });
  }

  it('refuses a damaged member', async () => {
    const dir = scratchDir('zip-');
    const bytes = zip('convex-local-backend', data, { method: 0 });
    bytes[60] ^= 0xff;
    writeFileSync(path.join(dir, 'a.zip'), bytes);
    await assert.rejects(extractZipEntry(path.join(dir, 'a.zip'), 'convex-local-backend', path.join(dir, 'out')), /is damaged in the archive/);
  });

  it('refuses an archive without the binary, and a file that is not an archive', async () => {
    const dir = scratchDir('zip-');
    writeFileSync(path.join(dir, 'a.zip'), zip('dashboard.html', data));
    await assert.rejects(extractZipEntry(path.join(dir, 'a.zip'), 'convex-local-backend', path.join(dir, 'out')), /has no convex-local-backend/);
    writeFileSync(path.join(dir, 'b.zip'), '<html>rate limited</html>');
    await assert.rejects(extractZipEntry(path.join(dir, 'b.zip'), 'convex-local-backend', path.join(dir, 'out')), /not a zip archive/);
  });
});

describe('convex-local-backend: Convex Auth keys', () => {
  it('makes a one-line PKCS#8 key and the JWKS of its public half', () => {
    const [jwt, jwks] = convexAuthKeys();
    assert.equal(jwt.name, 'JWT_PRIVATE_KEY');
    assert.ok(!jwt.value.includes('\n'));
    assert.match(jwt.value, /^-----BEGIN PRIVATE KEY----- \S/);
    const pem = jwt.value.replace(/ (?!PRIVATE|KEY-)/g, '\n');
    const signature = createSign('RSA-SHA256').update('token').sign(pem);
    const { keys } = JSON.parse(jwks.value);
    assert.equal(keys[0].use, 'sig');
    assert.ok(createVerify('RSA-SHA256').update('token').verify(createPublicKey({ key: keys[0], format: 'jwk' }), signature));
  });
});

describe('convex-local-backend: another deployment in reach', () => {
  const reach: [what: string, setup: { env?: NodeJS.ProcessEnv; file?: [name: string, text: string] }, named: string][] = [
    ['a deploy key in the environment', { env: { CONVEX_DEPLOY_KEY: 'prod:real|s3cret' } }, 'CONVEX_DEPLOY_KEY in the environment'],
    ['a deployment token in the environment', { env: { CONVEX_DEPLOYMENT_TOKEN: 's3cret' } }, 'CONVEX_DEPLOYMENT_TOKEN in the environment'],
    ['a deploy key in .env.local', { file: ['.env.local', 'CONVEX_DEPLOY_KEY=prod:real|s3cret\n'] }, 'CONVEX_DEPLOY_KEY in .env.local'],
    ['a deployment in .env', { file: ['.env', 'export CONVEX_DEPLOYMENT=dev:real # s3cret\n'] }, 'CONVEX_DEPLOYMENT in .env'],
  ];
  for (const [what, setup, named] of reach) {
    it(`refuses ${what}, naming it and never its value`, () => {
      const dir = scratchDir('deployment-');
      if (setup.file) writeFileSync(path.join(dir, setup.file[0]), setup.file[1]);
      assert.throws(() => checkNoOtherDeployment(setup.env ?? {}, dir), (e: Error) => e.message.includes(named) && !e.message.includes('s3cret'));
    });
  }

  it('lets other Convex variables be', () => {
    const dir = scratchDir('deployment-');
    writeFileSync(path.join(dir, '.env.local'), 'NEXT_PUBLIC_CONVEX_URL=https://db.example.com\n');
    assert.doesNotThrow(() => checkNoOtherDeployment({ CONVEX_SELF_HOSTED_URL: 'https://db.example.com', CONVEX_DEPLOYMENT: '' }, dir));
  });
});

describe('convex-local-backend: version', () => {
  afterEach(() => {
    server.routes = {};
    server.hits = [];
  });

  it('takes the version input without asking', async () => {
    const r = await run('version', runner(), { VERSION });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.outputs.version, VERSION);
    assert.deepEqual(server.hits, []);
  });

  it('asks for the latest, and retries a failed lookup', async () => {
    server.routes['/v1/local_backend_version'] = [503, { version: VERSION }];
    const r = await run('version', runner());
    assert.equal(r.code, 0, r.out);
    assert.equal(r.outputs.version, VERSION);
    assert.match(r.out, /::warning::Could not read the latest backend version \(attempt 1 of 3\)/);
  });

  it('gives up after its attempts and says to pin a version', async () => {
    server.routes['/v1/local_backend_version'] = [502];
    const r = await run('version', runner(), { ATTEMPTS: '2' });
    assert.equal(r.code, 1);
    assert.equal(server.hits.length, 2);
    assert.match(r.out, /::error::Could not read the latest backend version .* after 2 attempt\(s\): it answered 502\. Pin one with the version input/);
  });

  it('does not retry an answer it does not recognise', async () => {
    server.routes['/v1/local_backend_version'] = [{ version: '../../etc' }];
    const r = await run('version', runner());
    assert.equal(r.code, 1);
    assert.equal(server.hits.length, 1);
    assert.match(r.out, /a version this action does not recognise/);
  });
});

describe('convex-local-backend: binary', () => {
  afterEach(() => {
    server.routes = {};
    server.hits = [];
  });
  const asset = () => zip('convex-local-backend', Buffer.from(FAKE_BACKEND));

  it('downloads and unpacks the binary where the Convex CLI keeps it', async () => {
    server.routes[ASSET] = [asset()];
    const r = await run('binary', runner({ cached: false }));
    assert.equal(r.code, 0, r.out);
    assert.equal(r.outputs.downloaded, 'true');
    assert.match(r.outputs.path, new RegExp(`/home/\\.cache/convex/binaries/${VERSION}/convex-local-backend$`));
    assert.equal(statSync(r.outputs.path).mode & 0o111, 0o111);
  });

  it('downloads nothing when the cache restored a binary that runs', async () => {
    const r = await run('binary', runner());
    assert.equal(r.code, 0, r.out);
    assert.equal(r.outputs.downloaded, 'false');
    assert.deepEqual(server.hits, []);
  });

  it('downloads again over a restored binary that does not run', async () => {
    server.routes[ASSET] = [asset()];
    const r = await run('binary', runner(), { FAKE_BACKEND_BROKEN: '1' });
    // The new one does not run either, here: the fake reads the same variable.
    assert.equal(r.code, 1);
    assert.equal(server.hits.length, 1);
    assert.match(r.out, /does not run on this machine/);
  });

  for (const [what, failure] of [['a gateway error', 502], ['a body cut off halfway', 'truncated'], ['a damaged archive', Buffer.from('PK not really')]]) {
    it(`retries ${what}, and succeeds when the download recovers`, async () => {
      server.routes[ASSET] = [failure, asset()];
      const r = await run('binary', runner({ cached: false }));
      assert.equal(r.code, 0, r.out);
      assert.equal(server.hits.length, 2);
      assert.match(r.out, /::warning::The backend download failed \(attempt 1 of 3\); retrying in 0s/);
    });
  }

  it('gives up after its attempts', async () => {
    server.routes[ASSET] = [504];
    const r = await run('binary', runner({ cached: false }));
    assert.equal(r.code, 1);
    assert.equal(server.hits.length, 3);
    assert.match(r.out, /::error::Could not download the backend from .* after 3 attempt\(s\): it answered 504/);
  });

  it('does not retry a release that has no asset for this machine', async () => {
    const r = await run('binary', runner({ cached: false }));
    assert.equal(r.code, 1);
    assert.equal(server.hits.length, 1);
    assert.match(r.out, /answered 404: this release has no asset for this machine/);
  });
});

describe('convex-local-backend: start', () => {
  it('starts the backend on loopback, sets its environment before the push, and exports what later steps need', async () => {
    const port = await freePort();
    const fakes = runner();
    const r = await run('start', fakes, {
      PORT: String(port),
      BACKEND_ENV: 'SITE_URL=http://localhost:3000',
      AUTH_KEYS: 'true',
      URL_ENV: 'NEXT_PUBLIC_CONVEX_URL VITE_CONVEX_URL',
      SITE_URL_ENV: 'E2E_CONVEX_SITE_URL',
      TZ: 'Europe/Prague',
      // Not a deployment selector, so allowed, but never inherited by the push.
      CONVEX_SELF_HOSTED_URL: 'https://db.example.com',
    });
    assert.equal(r.code, 0, r.out);
    const url = `http://127.0.0.1:${port}`;
    const key = r.outputs['admin-key'];
    assert.match(key, /^e2e\|[0-9a-f]{64}$/);
    assert.equal(r.outputs.url, url);
    assert.equal(r.outputs['site-url'], `http://127.0.0.1:${port + 1}`);
    assert.ok(alive(Number(r.outputs.pid)), 'the backend outlives the step');

    // Masked before anything could print it, and the instance secret and the
    // two Convex Auth keys too.
    const masks = [...r.out.matchAll(/^::add-mask::(.*)$/gm)].map((m) => m[1]);
    assert.ok(masks.includes(key));
    assert.equal(masks.length, 4);
    assert.ok(masks.some((m) => m.startsWith('-----BEGIN PRIVATE KEY-----')), 'the session-signing key is masked');
    assert.ok(masks.some((m) => m.startsWith('{"keys":')), 'the JWKS is masked');

    assert.match(r.backend, /keygen e2e secret-length=64/);
    const serve = /^serve (.*) tz=(\S+)$/m.exec(r.backend)!;
    assert.ok(serve[1].includes(`--interface 127.0.0.1 --port ${port} --site-proxy-port ${port + 1} --instance-name e2e`));
    assert.ok(serve[1].includes('--disable-beacon'));
    assert.ok(serve[1].includes(path.join(fakes.root, 'temp', `convex-local-backend-${port}`, 'db.sqlite3')));
    assert.equal(serve[2], 'unset', 'the backend refuses a TZ');

    assert.match(r.backend, new RegExp(`env auth=Convex ${key.replace('|', '\\|')} names=JWT_PRIVATE_KEY,JWKS,SITE_URL`));
    assert.match(r.npx, /^npx convex deploy --env-file \S+ --typecheck disable tz=Europe\/Prague deploykey=unset selfhosted=unset$/m);
    assert.ok(r.npx.includes(`env-file:\nCONVEX_SELF_HOSTED_URL=${url}\nCONVEX_SELF_HOSTED_ADMIN_KEY=${key}\n`));
    assert.match(r.npx, /backend env at push: .*"SITE_URL"/, 'set before the push');
    assert.equal(statSync(r.outputs['env-file']).mode & 0o777, 0o600);

    assert.equal(
      r.env,
      [
        `CONVEX_SELF_HOSTED_URL=${url}`,
        `CONVEX_SELF_HOSTED_ADMIN_KEY=${key}`,
        `NEXT_PUBLIC_CONVEX_URL=${url}`,
        `VITE_CONVEX_URL=${url}`,
        `E2E_CONVEX_SITE_URL=http://127.0.0.1:${port + 1}`,
        '',
      ].join('\n'),
    );
    assert.match(r.summary, /Throwaway Convex backend\*\* at http:\/\/127\.0\.0\.1:\d+, functions pushed\. Exported: CONVEX_SELF_HOSTED_URL/);
  });

  it('starts without pushing, and exports nothing, when asked', async () => {
    const port = await freePort();
    const r = await run('start', runner(), { PORT: String(port), PUSH: 'false', EXPORT_ENV: 'false', CONVEX_DEPLOY_KEY: 'prod:real|s3cret' });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.npx, '');
    assert.equal(r.env, '');
    assert.ok(existsSync(r.outputs['env-file']));
  });

  it('keeps a deploy key in the job away from its own push', async () => {
    const port = await freePort();
    const r = await run('start', runner(), { PORT: String(port), EXPORT_ENV: 'false', CONVEX_DEPLOY_KEY: 'prod:real|s3cret' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.npx, /deploykey=unset/);
  });

  it('refuses to export over a deploy key, before starting anything', async () => {
    const r = await run('start', runner(), { PORT: String(await freePort()), CONVEX_DEPLOY_KEY: 'prod:real|s3cret' });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error::Found CONVEX_DEPLOY_KEY in the environment/);
    assert.ok(!r.out.includes('s3cret'));
    assert.equal(r.backend, '');
  });

  it('stops its backend and shows the log when the push fails', async () => {
    const port = await freePort();
    const r = await run('start', runner(), { PORT: String(port), FAKE_PUSH: 'fail' });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error::npx convex deploy failed \(exit 1\)/);
    assert.match(r.out, /The backend's log/);
    assert.equal(r.outputs.pid, undefined);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(alive(backendPid(r)), false);
    assert.ok(await free(port));
  });

  it('stops a push that hangs', async () => {
    const started = Date.now();
    const r = await run('start', runner(), { PORT: String(await freePort()), FAKE_PUSH: 'hang', PUSH_TIMEOUT: '1' });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error::npx convex deploy did not finish within 1s and was stopped/);
    assert.ok(Date.now() - started < 15_000);
  });

  it('stops waiting at once for a backend that exited', async () => {
    const started = Date.now();
    const r = await run('start', runner(), { PORT: String(await freePort()), FAKE_BACKEND_MODE: 'exit' });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error::The throwaway Convex backend did not start: the backend exited \(exit 3\) before it answered/);
    assert.match(r.out, /panic: fake backend died/);
    assert.ok(Date.now() - started < 10_000);
  });

  it('gives up on a backend that never answers, and stops it', async () => {
    const r = await run('start', runner(), { PORT: String(await freePort()), FAKE_BACKEND_MODE: 'hang', READY_TIMEOUT: '1' });
    assert.equal(r.code, 1);
    assert.match(r.out, /did not answer at http:\/\/127\.0\.0\.1:\d+\/instance_name within 1s/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(alive(backendPid(r)), false);
  });

  it('refuses a backend that answers with another instance name', async () => {
    const r = await run('start', runner(), { PORT: String(await freePort()), FAKE_BACKEND_MODE: 'other' });
    assert.equal(r.code, 1);
    assert.match(r.out, /another backend \(someone-else\) answers/);
  });

  it('refuses a port that is taken, before starting anything', async () => {
    const port = await freePort();
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(port + 1, '127.0.0.1', resolve));
    try {
      const r = await run('start', runner(), { PORT: String(port) });
      assert.equal(r.code, 1);
      assert.match(r.out, new RegExp(`::error::Port ${port + 1} on 127\\.0\\.0\\.1 is in use`));
      assert.equal(r.backend, '');
    } finally {
      holder.close();
    }
  });

  it('stops its backend when the backend refuses its environment', async () => {
    const r = await run('start', runner(), { PORT: String(await freePort()), BACKEND_ENV: 'A=1', FAKE_ENV_STATUS: '400' });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error::The backend refused its environment variables \(400\): refused/);
    assert.equal(r.npx, '');
  });

  it('streams the functions\' logs when asked, and says how to stop the stream', async () => {
    const r = await run('start', runner(), { PORT: String(await freePort()), FUNCTION_LOGS: 'true' });
    assert.equal(r.code, 0, r.out);
    // Detached: it may write after the step has ended.
    const log = path.join(path.dirname(r.outputs['env-file']), '..', 'npx.log');
    for (let i = 0; i < 40 && !readFileSync(log, 'utf8').includes('npx convex logs'); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(readFileSync(log, 'utf8'), /^npx convex logs --env-file \S+convex-local-backend-\d+\.env /m);
    assert.match(r.outputs['function-logs-pid'], /^\d+$/);
    assert.match(r.outputs['function-log-file'], /-functions\.log$/);
  });
});

describe('convex-local-backend: action.yml', () => {
  const steps = Object.fromEntries(action.runs.steps.map((s) => [s.id ?? s.name, s]));

  it('caches the binary under one key, ending in the architecture, saved right after a download', () => {
    const restore = steps.restore;
    const save = action.runs.steps.find((s) => s.name === 'Save the backend binary')!;
    assert.equal(restore.with.key, save.with.key);
    assert.equal(restore.with.path, save.with.path);
    assert.match(restore.with.key, /-\$\{\{ runner\.arch \}\}$/);
    assert.equal(restore.with.path, '~/.cache/convex/binaries/${{ steps.version.outputs.version }}');
    assert.equal(save.if, "inputs.cache == 'true' && steps.binary.outputs.downloaded == 'true'");
    assert.ok(action.runs.steps.indexOf(save) < action.runs.steps.indexOf(steps.start), 'before the start, which can fail');
  });

  it('downloads from the release and asks version.convex.dev, as the Convex CLI does', () => {
    assert.equal(steps.binary.env.DOWNLOAD_BASE_URL, 'https://github.com/convex/convex-backend/releases/download');
    assert.equal(steps.version.env.VERSION_URL, 'https://version.convex.dev/v1/local_backend_version');
  });

  it('exposes every output the start step writes', () => {
    for (const name of ['url', 'site-url', 'admin-key', 'env-file', 'pid', 'log-file', 'function-log-file', 'function-logs-pid']) {
      assert.equal(action.outputs[name].value, `\${{ steps.start.outputs.${name} }}`);
    }
    assert.equal(action.outputs.version.value, '${{ steps.version.outputs.version }}');
  });

  it('checks the inputs with the defaults, from the action directory', () => {
    const step = findStep(action, 'Check the inputs');
    const env: NodeJS.ProcessEnv = { GITHUB_ACTION_PATH: path.dirname(SCRIPT) };
    for (const [name, value] of Object.entries(step.env)) env[name] = action.inputs[/inputs\.([a-z-]+)/.exec(value)![1]].default;
    assert.equal(runStep(step, { env }).code, 0);
    const bad = runStep(step, { env: { ...env, PORT: 'http' } });
    assert.equal(bad.code, 1);
    assert.match(bad.out, /::error::port must be a whole number/);
  });

  it('never interpolates a value into a script', () => {
    for (const step of action.runs.steps) if (step.run) assert.ok(!step.run.includes('${{'), step.name);
  });
});
