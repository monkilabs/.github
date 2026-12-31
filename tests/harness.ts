// Runs one real `run:` step of a composite action the way GitHub runs it, with
// fake commands first on PATH, so a step's logic is tested as written instead
// of as a copy.
//
// A step with `shell: bash` runs as `bash --noprofile --norc -eo pipefail
// <file>`, as GitHub runs it. That -e matters: several steps here rely on it,
// or guard against it.
//
// The environment is built from scratch, not copied from this process: a test
// started from a git hook would otherwise hand GIT_DIR to every `git` a step
// runs. No dependency: the YAML is read with `yq` (on GitHub's Ubuntu images)
// or, failing that, Python with PyYAML.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A step as its YAML has it. These fields are typed as if every step had
 * them: a test that reads one the step lacks should fail, and does.
 */
export interface Step {
  id: string;
  name: string;
  uses: string;
  run: string;
  shell: string;
  env: Record<string, string>;
  with: Record<string, any>;
  [field: string]: any;
}

export interface Action {
  inputs: Record<string, { description: string; required?: boolean; default?: string }>;
  runs: { using: string; steps: Step[] };
  [field: string]: any;
}

export interface Workflow {
  jobs: Record<string, { steps: Step[]; [field: string]: any }>;
  [field: string]: any;
}

export const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function has(command: string) {
  return spawnSync('sh', ['-c', `command -v ${command}`], { stdio: 'ignore' }).status === 0;
}

function yamlToJson(file: string): string {
  if (has('yq')) return execFileSync('yq', ['-o=json', '.', file], { encoding: 'utf8' });
  return execFileSync(
    'python3',
    ['-c', 'import json, sys, yaml; json.dump(yaml.safe_load(open(sys.argv[1])), sys.stdout)', file],
    { encoding: 'utf8' },
  );
}

/** The parsed action.yml of actions/<name>. */
export function readAction(name: string): Action {
  return JSON.parse(yamlToJson(path.join(REPO_ROOT, 'actions', name, 'action.yml')));
}

/** The step with this exact name; throws, so a renamed step fails its tests loudly. */
export function findStep(action: Action, name: string): Step {
  const step = action.runs.steps.find((s) => s.name === name);
  if (!step?.run) throw new Error(`no run step named "${name}"`);
  return step;
}

/** The parsed .github/workflows/<file> of this repository. */
export function readWorkflow(file: string): Workflow {
  return JSON.parse(yamlToJson(path.join(REPO_ROOT, '.github', 'workflows', file)));
}

/** A workflow job's step with this exact name; throws, as findStep does. */
export function findJobStep(workflow: Workflow, job: string, name: string): Step {
  const step = workflow.jobs?.[job]?.steps?.find((s) => s.name === name);
  if (!step?.run) throw new Error(`no run step named "${name}" in job "${job}"`);
  return step;
}

/** Temporary directories, removed by cleanUp(). */
const roots: string[] = [];

export function scratchDir(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

export function cleanUp() {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/**
 * Runs the step's script with `env` and with each of `fakes` (name -> script)
 * as an executable first on PATH. Returns the exit code, stdout and stderr
 * together, and what the step wrote to GITHUB_OUTPUT.
 */
export function runStep(step: Partial<Step>, { env = {}, fakes = {}, cwd }: { env?: NodeJS.ProcessEnv; fakes?: Record<string, string>; cwd?: string } = {}) {
  const root = scratchDir('action-step-');
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  for (const [name, body] of Object.entries(fakes)) {
    writeFileSync(path.join(bin, name), body);
    chmodSync(path.join(bin, name), 0o755);
  }
  const script = path.join(root, 'step.sh');
  const output = path.join(root, 'output');
  writeFileSync(script, step.run ?? 'exit 99');
  writeFileSync(output, '');
  if (step.shell !== 'bash') throw new Error(`step "${step.name}" must say shell: bash, a composite action needs one`);
  const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
    encoding: 'utf8',
    cwd: cwd ?? root,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: root,
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: output,
      ...env,
    },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, output: readFileSync(output, 'utf8') };
}

/** A `sleep` that returns at once, so retry loops cost no time. */
export const INSTANT_SLEEP = '#!/bin/sh\nexit 0\n';
