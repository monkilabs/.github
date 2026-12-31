// The convex-local-backend action's logic, one subcommand per step of
// action.yml:
//
//   check    every input, before anything is downloaded or started
//   version  the backend version to run: the `version` input, or the latest
//   binary   that version's binary under ~/.cache/convex/binaries, downloaded
//            when the cache did not restore it
//   start    starts it, waits until it answers, sets its environment, pushes
//            the functions, and writes the outputs and the job's environment
//
// Node's standard library only: the caller's node_modules is not guaranteed to
// have anything else. The inputs arrive as environment variables set by
// action.yml, never interpolated into a script.
//
// WHY NOT `npx convex dev`. The CLI's anonymous local deployment would start
// the backend too, but it downloads the dashboard after starting the backend,
// and a failed dashboard download left the backend running and every retry
// failing on its port. It keeps a file watcher running for the rest of the
// job, writes its deployment into .env.local, and keeps the admin key to
// itself. Here the binary is the only download, the action owns the process,
// health is an HTTP answer rather than a line in a log, and the admin key is
// an output.
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

/** An expected failure: printed as one `::error::` line, without a stack. */
export class ActionError extends Error {}

/** A failure that another attempt cannot fix. */
class FinalError extends ActionError {}

/** The Convex CLI's own pattern for a backend version. */
export const VERSION_PATTERN = /^precompiled-[0-9]{4}-[0-9]{2}-[0-9]{2}-[A-Za-z0-9._-]+$/;

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Variables that point the Convex CLI at a deployment. A later `npx convex`
 * command reads a deploy key before the self-hosted pair, so with one of these
 * set it would act on that deployment instead of the throwaway one.
 */
export const DEPLOYMENT_SELECTORS = ['CONVEX_DEPLOY_KEY', 'CONVEX_DEPLOYMENT_TOKEN', 'CONVEX_DEPLOYMENT'];

/** Removed from the push's environment, so only the env file chooses the deployment. */
const INHERITED_DEPLOYMENT = [
  ...DEPLOYMENT_SELECTORS,
  'CONVEX_SELF_HOSTED_URL',
  'CONVEX_SELF_HOSTED_ADMIN_KEY',
  'CONVEX_URL',
  'CONVEX_SITE_URL',
];

/** An environment variable for the backend. */
export interface Variable {
  name: string;
  value: string;
}

/** The release asset's target triple for this machine; null when Convex ships none. */
export function platformTarget(platform: string = process.platform, arch: string = process.arch): string | null {
  const targets: Record<string, string> = {
    'linux-x64': 'x86_64-unknown-linux-gnu',
    'linux-arm64': 'aarch64-unknown-linux-gnu',
    'darwin-x64': 'x86_64-apple-darwin',
    'darwin-arm64': 'aarch64-apple-darwin',
  };
  return targets[`${platform}-${arch}`] ?? null;
}

/** Where the binary of `version` lives: the Convex CLI's own location, so a later `npx convex dev` reuses it. */
export function binaryPath(version: string, home = homedir()) {
  return path.join(home, '.cache', 'convex', 'binaries', version, 'convex-local-backend');
}

/** `NAME=value` lines, blank lines skipped. `what` names the input in the error. */
export function parseEnvLines(text: string | undefined, what: string): Variable[] {
  const vars: Variable[] = [];
  const lines = (text ?? '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (line.trim() === '') continue;
    const eq = line.indexOf('=');
    const name = eq > 0 ? line.slice(0, eq) : '';
    if (!NAME_PATTERN.test(name)) throw new ActionError(`Line ${i + 1} of ${what} is not NAME=value.`);
    vars.push({ name, value: line.slice(eq + 1) });
  }
  return vars;
}

/** Variable names separated by spaces, commas or newlines. */
export function parseNames(text: string | undefined, what: string): string[] {
  const names = (text ?? '').split(/[\s,]+/).filter(Boolean);
  for (const name of names) {
    if (!NAME_PATTERN.test(name)) throw new ActionError(`${what} has '${name}', which is not a variable name.`);
  }
  return names;
}

function wholeNumber(value: string | undefined, what: string, { min = 0, max = Number.MAX_SAFE_INTEGER }: { min?: number; max?: number } = {}): number {
  if (!/^[0-9]+$/.test(value ?? '') || Number(value) < min || Number(value) > max) {
    throw new ActionError(`${what} must be a whole number from ${min} to ${max}, got '${value ?? ''}'.`);
  }
  return Number(value);
}

function flag(value: string | undefined, what: string): boolean {
  if (value !== 'true' && value !== 'false') throw new ActionError(`${what} must be 'true' or 'false', got '${value ?? ''}'.`);
  return value === 'true';
}

function oneOf(value: string | undefined, allowed: string[], what: string): string {
  if (value === undefined || !allowed.includes(value)) throw new ActionError(`${what} must be ${allowed.map((a) => `'${a}'`).join(', ')}, got '${value ?? ''}'.`);
  return value;
}

/** Each input's environment variable and check. Each error names the input as the caller wrote it. */
const INPUTS = {
  version: (env) => {
    const version = env.VERSION ?? '';
    if (version !== '' && !VERSION_PATTERN.test(version)) {
      throw new ActionError(`version must look like precompiled-YYYY-MM-DD-<build>, got '${version}'.`);
    }
    return version;
  },
  // The site proxy takes the next port, so the last one cannot be used.
  port: (env) => wholeNumber(env.PORT, 'port', { min: 1024, max: 65534 }),
  instanceName: (env) => {
    const name = env.INSTANCE_NAME ?? '';
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      throw new ActionError(`instance-name must be lowercase letters, digits and hyphens, got '${name}'.`);
    }
    return name;
  },
  backendEnv: (env) => parseEnvLines(env.BACKEND_ENV, 'the env input'),
  authKeys: (env) => flag(env.AUTH_KEYS, 'convex-auth-keys'),
  push: (env) => flag(env.PUSH, 'push'),
  typecheck: (env) => oneOf(env.TYPECHECK, ['enable', 'try', 'disable'], 'typecheck'),
  pushTimeout: (env) => wholeNumber(env.PUSH_TIMEOUT, 'push-timeout-seconds', { min: 1 }),
  readyTimeout: (env) => wholeNumber(env.READY_TIMEOUT, 'ready-timeout-seconds', { min: 1 }),
  attempts: (env) => wholeNumber(env.ATTEMPTS, 'attempts', { min: 1, max: 10 }),
  retrySeconds: (env) => wholeNumber(env.RETRY_SECONDS, 'retry-seconds'),
  exportEnv: (env) => flag(env.EXPORT_ENV, 'export-env'),
  urlEnv: (env) => parseNames(env.URL_ENV, 'url-env'),
  siteUrlEnv: (env) => parseNames(env.SITE_URL_ENV, 'site-url-env'),
  functionLogs: (env) => flag(env.FUNCTION_LOGS, 'function-logs'),
} satisfies Record<string, (env: NodeJS.ProcessEnv) => unknown>;

type InputName = keyof typeof INPUTS;
export type Inputs = { [Name in InputName]: ReturnType<(typeof INPUTS)[Name]> };
type Retries = Pick<Inputs, 'attempts' | 'retrySeconds'>;

/** The inputs a step uses, checked; every input by default, which is what `check` runs. */
export function readInputs(env = process.env, names = Object.keys(INPUTS) as InputName[]): Inputs {
  // Typed as all of them. Which ones a step has, STEP_INPUTS says.
  return Object.fromEntries(names.map((name) => [name, INPUTS[name](env)])) as Inputs;
}

/** The inputs each subcommand reads, so each step of action.yml passes only those. */
export const STEP_INPUTS: Record<string, InputName[]> = {
  check: Object.keys(INPUTS) as InputName[],
  version: ['version', 'attempts', 'retrySeconds'],
  binary: ['attempts', 'retrySeconds'],
  start: ['port', 'instanceName', 'backendEnv', 'authKeys', 'push', 'typecheck', 'pushTimeout', 'readyTimeout', 'exportEnv', 'urlEnv', 'siteUrlEnv', 'functionLogs'],
};

// ---- GitHub's files and commands -------------------------------------------

function appendLine(file: string, name: string, value: string) {
  if (/[\r\n]/.test(value)) throw new Error(`${name} has a line break, which ${file} cannot hold`);
  if (process.env[file]) appendFileSync(process.env[file], `${name}=${value}\n`);
}

const setOutput = (name: string, value: unknown) => appendLine('GITHUB_OUTPUT', name, String(value));
const exportVariable = (name: string, value: string) => appendLine('GITHUB_ENV', name, String(value));

/** Hides `value` in every later line of the job's log. */
export function mask(value: string) {
  const data = value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.log(`::add-mask::${data}`);
}

function summary(markdown: string) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

const sleep = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

// ---- version ---------------------------------------------------------------

/**
 * The input when set; otherwise the version the Convex CLI would download,
 * from version.convex.dev, tried `attempts` times. Fails rather than guess:
 * without a version there is no binary to download, and pinning one is the
 * way to run while the lookup is down.
 */
export async function resolveVersion(inputs: Retries & Pick<Inputs, 'version'>, versionUrl: string): Promise<string> {
  if (inputs.version) return inputs.version;
  let reason = '';
  for (let attempt = 1; attempt <= inputs.attempts; attempt++) {
    try {
      const response = await fetch(versionUrl, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`it answered ${response.status}`);
      const version = ((await response.json()) as { version?: unknown } | null)?.version;
      if (typeof version === 'string' && VERSION_PATTERN.test(version)) return version;
      // A wrong answer will not be right a second later.
      throw new FinalError(`${versionUrl} answered a version this action does not recognise: ${JSON.stringify(version)}. Pin one with the version input.`);
    } catch (error) {
      if (error instanceof FinalError) throw error;
      reason = (error as Error).message;
    }
    if (attempt < inputs.attempts) {
      const pause = attempt * inputs.retrySeconds;
      console.log(`::warning::Could not read the latest backend version (attempt ${attempt} of ${inputs.attempts}); retrying in ${pause}s: ${reason}`);
      await sleep(pause);
    }
  }
  throw new ActionError(`Could not read the latest backend version from ${versionUrl} after ${inputs.attempts} attempt(s): ${reason}. Pin one with the version input to run without the lookup.`);
}

// ---- binary ----------------------------------------------------------------

/**
 * Extracts the archive member `entryName` to `dest`, checking its size and
 * CRC. Enough of the zip format for Convex's release assets: one member,
 * stored or deflated, no zip64, no encryption.
 */
export async function extractZipEntry(zipPath: string, entryName: string, dest: string) {
  const fd = openSync(zipPath, 'r');
  let entry: { flags: number; method: number; crc: number; compressedSize: number; size: number; offset: number } | undefined;
  let dataStart: number;
  try {
    const size = fstatSync(fd).size;
    // The end-of-central-directory record is the last 22 bytes, plus a comment of up to 64 KiB.
    const tailLength = Math.min(size, 22 + 0xffff);
    const tail = Buffer.alloc(tailLength);
    readSync(fd, tail, 0, tailLength, size - tailLength);
    let eocd = -1;
    for (let i = tailLength - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new ActionError('the download is not a zip archive');
    const count = tail.readUInt16LE(eocd + 10);
    const directorySize = tail.readUInt32LE(eocd + 12);
    const directoryOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || directoryOffset === 0xffffffff) throw new ActionError('the archive is zip64, which this action does not read');
    if (directoryOffset + directorySize > size) throw new ActionError('the archive is cut short');
    const directory = Buffer.alloc(directorySize);
    readSync(fd, directory, 0, directorySize, directoryOffset);
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > directory.length || directory.readUInt32LE(p) !== 0x02014b50) throw new ActionError('the archive\'s directory is damaged');
      const nameLength = directory.readUInt16LE(p + 28);
      const name = directory.toString('utf8', p + 46, p + 46 + nameLength);
      if (name === entryName) {
        entry = {
          flags: directory.readUInt16LE(p + 8),
          method: directory.readUInt16LE(p + 10),
          crc: directory.readUInt32LE(p + 16),
          compressedSize: directory.readUInt32LE(p + 20),
          size: directory.readUInt32LE(p + 24),
          offset: directory.readUInt32LE(p + 42),
        };
      }
      p += 46 + nameLength + directory.readUInt16LE(p + 30) + directory.readUInt16LE(p + 32);
    }
    if (!entry) throw new ActionError(`the archive has no ${entryName}`);
    if (entry.flags & 1) throw new ActionError(`${entryName} is encrypted in the archive`);
    if (entry.compressedSize === 0xffffffff || entry.size === 0xffffffff) throw new ActionError('the archive is zip64, which this action does not read');
    const local = Buffer.alloc(30);
    readSync(fd, local, 0, 30, entry.offset);
    if (local.readUInt32LE(0) !== 0x04034b50) throw new ActionError('the archive\'s member header is damaged');
    dataStart = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    if (dataStart + entry.compressedSize > size) throw new ActionError('the archive is cut short');
  } finally {
    closeSync(fd);
  }
  if (entry.method !== 0 && entry.method !== 8) throw new ActionError(`${entryName} uses compression method ${entry.method}, which this action does not read`);

  let crc = 0;
  let written = 0;
  const check = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      crc = zlib.crc32(chunk, crc);
      written += chunk.length;
      done(null, chunk);
    },
  });
  const stages: (NodeJS.ReadableStream | NodeJS.WritableStream | NodeJS.ReadWriteStream)[] = [];
  if (entry.compressedSize > 0) {
    stages.push(createReadStream(zipPath, { start: dataStart, end: dataStart + entry.compressedSize - 1 }));
  } else {
    stages.push(Readable.from([]));
  }
  if (entry.method === 8) stages.push(zlib.createInflateRaw());
  stages.push(check, createWriteStream(dest, { mode: 0o755 }));
  try {
    await pipeline(stages);
  } catch (error) {
    throw new ActionError(`could not unpack ${entryName}: ${(error as Error).message}`);
  }
  if (written !== entry.size || crc >>> 0 !== entry.crc) {
    throw new ActionError(`${entryName} is damaged in the archive (${written} of ${entry.size} bytes, CRC ${crc >>> 0 === entry.crc ? 'matches' : 'does not match'})`);
  }
  chmodSync(dest, 0o755);
}

/** True when the binary at `file` runs: a cut-off restore or download does not. */
function runs(file: string): boolean {
  try {
    execFileSync(file, ['--help'], { stdio: 'ignore', timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Downloads and unpacks one release asset, `attempts` times at most. A 404 is
 * final (no such asset); any other failure (a 5xx, a reset connection, a body
 * cut off, a damaged archive) is retried, `attempt * retrySeconds` apart.
 */
async function download(url: string, dest: string, inputs: Retries) {
  const work = `${dest}.download`;
  mkdirSync(path.dirname(dest), { recursive: true });
  for (let attempt = 1; ; attempt++) {
    let reason: string;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
      if (response.status === 404 || response.status === 410) {
        throw new FinalError(`${url} answered ${response.status}: this release has no asset for this machine. Check the version input.`);
      }
      if (!response.ok || !response.body) throw new Error(`it answered ${response.status}`);
      await pipeline(Readable.fromWeb(response.body as ReadableStream), createWriteStream(`${work}.zip`));
      const expected = Number(response.headers.get('content-length'));
      const got = statSync(`${work}.zip`).size;
      if (!response.headers.get('content-encoding') && expected > 0 && got !== expected) {
        throw new Error(`the download stopped after ${got} of ${expected} bytes`);
      }
      await extractZipEntry(`${work}.zip`, 'convex-local-backend', work);
      renameSync(work, dest);
      return;
    } catch (error) {
      if (error instanceof FinalError) throw error;
      reason = (error as Error).message;
    } finally {
      rmSync(`${work}.zip`, { force: true });
      rmSync(work, { force: true });
    }
    if (attempt >= inputs.attempts) {
      throw new ActionError(`Could not download the backend from ${url} after ${inputs.attempts} attempt(s): ${reason}`);
    }
    const pause = attempt * inputs.retrySeconds;
    console.log(`::warning::The backend download failed (attempt ${attempt} of ${inputs.attempts}); retrying in ${pause}s: ${reason}`);
    await sleep(pause);
  }
}

/** The binary of `version`, downloaded unless a working one is already in place. */
export async function ensureBinary(version: string, inputs: Retries, downloadBaseUrl: string) {
  const target = platformTarget();
  if (!target) throw new ActionError(`Convex ships no local backend for ${process.platform} on ${process.arch}.`);
  const file = binaryPath(version);
  if (existsSync(file) && runs(file)) {
    console.log(`Backend ${version} is already in place.`);
    return { file, downloaded: false };
  }
  if (existsSync(file)) console.log(`The backend ${version} in place does not run; downloading it again.`);
  const url = `${downloadBaseUrl}/${version}/convex-local-backend-${target}.zip`;
  console.log(`Downloading the backend ${version} from ${url}`);
  await download(url, file, inputs);
  if (!runs(file)) throw new ActionError(`The downloaded backend ${version} does not run on this machine (${target}).`);
  return { file, downloaded: true };
}

// ---- start -----------------------------------------------------------------

/** Names that `.env.local` or `.env` assigns: the files the Convex CLI reads. */
function assignedIn(file: string): string[] {
  if (!existsSync(file)) return [];
  const names: string[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match) names.push(match[1]);
  }
  return names;
}

/**
 * With export-env, every later `npx convex` command is meant to reach this
 * backend. A deploy key or a CONVEX_DEPLOYMENT, in the environment or in a
 * file the CLI reads, would win over the exported pair, so a seed meant for
 * the throwaway backend would write to a real deployment. Names only, never
 * values.
 */
export function checkNoOtherDeployment(env = process.env, cwd = process.cwd()) {
  const found: string[] = [];
  for (const name of DEPLOYMENT_SELECTORS) {
    if (env[name]) found.push(`${name} in the environment`);
  }
  for (const file of ['.env.local', '.env']) {
    for (const name of assignedIn(path.join(cwd, file))) {
      if (DEPLOYMENT_SELECTORS.includes(name)) found.push(`${name} in ${file}`);
    }
  }
  if (found.length > 0) {
    throw new ActionError(
      `Found ${found.join(', ')}: every later \`npx convex\` command would act on that deployment instead of the throwaway backend. Remove it from this job, or set export-env to false and pass the env-file output to your commands.`,
    );
  }
}

function portIsFree(port: number) {
  return new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/** Polls `/instance_name` until this backend answers with its own name. */
async function waitUntilHealthy(url: string, instanceName: string, timeoutSeconds: number, exited: { status?: string }): Promise<string | null> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    if (exited.status) return `the backend exited (${exited.status}) before it answered`;
    try {
      const response = await fetch(`${url}/instance_name`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) {
        const name = (await response.text()).trim();
        if (name === instanceName) return null;
        return `another backend (${name}) answers at ${url}`;
      }
    } catch {
      // Not listening yet.
    }
    await sleep(0.25);
  }
  return `it did not answer at ${url}/instance_name within ${timeoutSeconds}s`;
}

/** Sets the backend's environment variables through its admin API, as `npx convex env set` does. */
async function setBackendEnv(url: string, adminKey: string, changes: Variable[]) {
  const response = await fetch(`${url}/api/update_environment_variables`, {
    method: 'POST',
    headers: { Authorization: `Convex ${adminKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ changes }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const body = (await response.text()).slice(0, 500);
    throw new ActionError(`The backend refused its environment variables (${response.status}): ${body}`);
  }
}

/**
 * Session-signing keys for Convex Auth, in the shapes it reads: a PKCS#8 key
 * on one line, and its public half as a JWKS. Made per run, for this backend
 * only, and never printed.
 */
export function convexAuthKeys(): Variable[] {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return [
    { name: 'JWT_PRIVATE_KEY', value: (privateKey.export({ type: 'pkcs8', format: 'pem' }) as string).trimEnd().replace(/\n/g, ' ') },
    { name: 'JWKS', value: JSON.stringify({ keys: [{ use: 'sig', ...publicKey.export({ format: 'jwk' }) }] }) },
  ];
}

/**
 * Runs `npx convex deploy` against this backend only: the env file is the
 * whole deployment selection, so neither the job's environment nor a
 * .env.local in the checkout can redirect it. Stopped, with its process
 * group, after `timeoutSeconds`.
 */
function push(envFile: string, inputs: Pick<Inputs, 'typecheck' | 'pushTimeout'>) {
  const env = { ...process.env };
  for (const name of INHERITED_DEPLOYMENT) delete env[name];
  return new Promise<void>((resolve, reject) => {
    const child = spawn('npx', ['convex', 'deploy', '--env-file', envFile, '--typecheck', inputs.typecheck], {
      stdio: ['ignore', 'inherit', 'inherit'],
      env,
      detached: true,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, 'SIGTERM');
      } catch {
        // already gone
      }
      setTimeout(() => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          // already gone
        }
      }, 10_000).unref();
    }, inputs.pushTimeout * 1000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new ActionError(`Could not run npx convex deploy: ${error.message}. Install your dependencies before this action.`));
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) reject(new ActionError(`npx convex deploy did not finish within ${inputs.pushTimeout}s and was stopped.`));
      else if (code !== 0) reject(new ActionError(`npx convex deploy failed (${signal ?? `exit ${code}`}); see its output above.`));
      else resolve();
    });
  });
}

function tail(file: string, lines = 40): string {
  try {
    return readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n');
  } catch {
    return '<no log>';
  }
}

export async function start(inputs: Omit<Inputs, 'version' | keyof Retries>, binary: string) {
  if (inputs.exportEnv) checkNoOtherDeployment();
  const { port } = inputs;
  const sitePort = port + 1;
  const url = `http://127.0.0.1:${port}`;
  const siteUrl = `http://127.0.0.1:${sitePort}`;
  for (const p of [port, sitePort]) {
    if (!(await portIsFree(p))) {
      throw new ActionError(`Port ${p} on 127.0.0.1 is in use. Stop what holds it, or pass another port (the backend takes port and port + 1).`);
    }
  }

  const temp = process.env.RUNNER_TEMP;
  if (!temp) throw new ActionError('RUNNER_TEMP is not set.');
  // Fresh every run: the backend is throwaway, and so is its data.
  const dataDir = path.join(temp, `convex-local-backend-${port}`);
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const logFile = path.join(temp, `convex-local-backend-${port}.log`);
  const envFile = path.join(temp, `convex-local-backend-${port}.env`);

  // The local backend panics on a TZ other than UTC, and says only that it
  // did not start; a developer's shell or a job often sets one.
  const backendEnv = { ...process.env };
  delete backendEnv.TZ;

  const instanceSecret = randomBytes(32).toString('hex');
  mask(instanceSecret);
  let adminKey: string;
  try {
    adminKey = execFileSync(binary, ['keygen', 'admin-key', '--instance-name', inputs.instanceName, '--instance-secret', instanceSecret], {
      encoding: 'utf8',
      env: backendEnv,
      timeout: 30_000,
    }).trim();
  } catch (error) {
    throw new ActionError(`The backend could not make an admin key: ${(error as { stderr?: string }).stderr || (error as Error).message}`);
  }
  if (!adminKey.startsWith(`${inputs.instanceName}|`) || /\s/.test(adminKey)) {
    throw new ActionError(`The backend made an admin key that is not '<instance-name>|<secret>'.`);
  }
  mask(adminKey);

  const log = openSync(logFile, 'w');
  const child = spawn(
    binary,
    [
      '--interface', '127.0.0.1',
      '--port', String(port),
      '--site-proxy-port', String(sitePort),
      '--instance-name', inputs.instanceName,
      '--instance-secret', instanceSecret,
      '--local-storage', path.join(dataDir, 'storage'),
      '--disable-beacon',
      path.join(dataDir, 'db.sqlite3'),
    ],
    // Its own process group and no handle on this step's output: it must
    // outlive this step, and a child holding the step's stdout open can stall
    // the runner when the step ends.
    { detached: true, stdio: ['ignore', log, log], env: backendEnv },
  );
  closeSync(log);
  // Unreferenced at once, so this script can end while the backend runs on.
  child.unref();
  const exited: { status?: string } = {};
  child.on('exit', (code, signal) => {
    exited.status = signal ?? `exit ${code}`;
  });
  child.on('error', (error) => {
    exited.status = error.message;
  });
  // A failed action writes no `pid` output, so nobody could stop what it
  // started: it stops the backend itself, and shows the backend's log.
  const stop = () => {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      // already gone
    }
    console.log(`The backend's log (${logFile}):\n${tail(logFile)}`);
  };
  const problem = await waitUntilHealthy(url, inputs.instanceName, inputs.readyTimeout, exited);
  if (problem) {
    stop();
    throw new ActionError(`The throwaway Convex backend did not start: ${problem}.`);
  }
  console.log(`The backend answers at ${url} (process ${child.pid}).`);

  try {
    writeFileSync(envFile, `CONVEX_SELF_HOSTED_URL=${url}\nCONVEX_SELF_HOSTED_ADMIN_KEY=${adminKey}\n`, { mode: 0o600 });

    // Before the push, so no function ever runs without its environment.
    const authKeys = inputs.authKeys ? convexAuthKeys() : [];
    // Throwaway keys, never printed, but masked like the admin key in case the
    // backend's log, shown on failure, ever echoes a value it was given.
    for (const key of authKeys) mask(key.value);
    const changes = [...authKeys, ...inputs.backendEnv];
    if (changes.length > 0) {
      await setBackendEnv(url, adminKey, changes);
      console.log(`Set ${changes.map((c) => c.name).join(', ')} on the backend.`);
    }

    if (inputs.push) {
      console.log('::group::npx convex deploy');
      try {
        await push(envFile, inputs);
      } finally {
        console.log('::endgroup::');
      }
    }
  } catch (error) {
    stop();
    throw error;
  }

  // Started last, so a failure above leaves nothing of it behind. It does not
  // end with the backend: stopping the backend early means stopping it too
  // (the function-logs-pid output).
  let functionLog = '';
  let functionLogsPid: number | '' = '';
  if (inputs.functionLogs) {
    functionLog = path.join(temp, `convex-local-backend-${port}-functions.log`);
    const out = openSync(functionLog, 'w');
    const env = { ...process.env };
    for (const name of INHERITED_DEPLOYMENT) delete env[name];
    const logs = spawn('npx', ['convex', 'logs', '--env-file', envFile], { detached: true, stdio: ['ignore', out, out], env });
    closeSync(out);
    logs.on('error', (error) => console.log(`::warning::Could not stream the functions' logs: ${error.message}`));
    logs.unref();
    functionLogsPid = logs.pid ?? '';
  }

  setOutput('url', url);
  setOutput('site-url', siteUrl);
  setOutput('admin-key', adminKey);
  setOutput('pid', child.pid);
  setOutput('log-file', logFile);
  setOutput('env-file', envFile);
  setOutput('function-log-file', functionLog);
  setOutput('function-logs-pid', functionLogsPid);
  if (inputs.exportEnv) {
    exportVariable('CONVEX_SELF_HOSTED_URL', url);
    exportVariable('CONVEX_SELF_HOSTED_ADMIN_KEY', adminKey);
  }
  for (const name of inputs.urlEnv) exportVariable(name, url);
  for (const name of inputs.siteUrlEnv) exportVariable(name, siteUrl);
  const exported = [...(inputs.exportEnv ? ['CONVEX_SELF_HOSTED_URL', 'CONVEX_SELF_HOSTED_ADMIN_KEY'] : []), ...inputs.urlEnv, ...inputs.siteUrlEnv];
  summary(`**Throwaway Convex backend** at ${url}${inputs.push ? ', functions pushed' : ''}.${exported.length ? ` Exported: ${exported.join(', ')}.` : ''}`);
}

// ---- entry point -----------------------------------------------------------

async function main(command: string) {
  if (!STEP_INPUTS[command]) throw new Error(`usage: backend.ts check | version | binary | start (got '${command ?? ''}')`);
  const inputs = readInputs(process.env, STEP_INPUTS[command]);
  switch (command) {
    case 'check':
      console.log('The inputs are valid.');
      return;
    case 'version': {
      const version = await resolveVersion(inputs, process.env.VERSION_URL!);
      setOutput('version', version);
      console.log(`Backend version: ${version}`);
      return;
    }
    case 'binary': {
      const { file, downloaded } = await ensureBinary(process.env.RESOLVED_VERSION!, inputs, process.env.DOWNLOAD_BASE_URL!);
      setOutput('path', file);
      setOutput('downloaded', downloaded);
      return;
    }
    case 'start':
      await start(inputs, process.env.BINARY!);
      return;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // exitCode, not exit(): exit() can cut off output still on its way to a pipe.
  main(process.argv[2]).catch((error) => {
    if (error instanceof ActionError) console.log(`::error::${error.message}`);
    else console.error(error);
    process.exitCode = 1;
  });
}
