// Which units a run mutates, and with which files. Before any setup: git and
// Node only, so a repository without units pays for a checkout and nothing
// else.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ManifestError, readManifestKey, type ManifestValue } from '../../lib/manifest.ts';
import { findUnits, ownerOf, type Owner, type Unit } from '../../lib/units.ts';

/** A unit to mutate. */
export interface SelectedUnit {
  dir: string;
  id: string;
  risk: string | string[];
  /** The lowest score for its risk; null for none. */
  floor: number | null;
  files: string[];
}

/** A problem with the inputs, the checkout or the run: it fails the step. */
export class RunError extends Error {}

/** The manifesto's starting floors. Low-risk units have none. */
const FLOORS: Record<string, number | null> = { critical: 80, standard: 60, low: null };

function git(args: string[], cwd: string): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 2 ** 30, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    throw new RunError(`git ${args[0]} failed: ${String((error as { stderr?: string }).stderr || (error as Error).message).trim()}`);
  }
}
const list = (text: string) => text.split('\0').filter(Boolean);

/** The lowest score per risk, from the manifest's mutation_floor. A risk it leaves out keeps the starting floor. */
export function readFloors(text: string): Record<string, number | null> {
  let own: ManifestValue;
  try {
    own = readManifestKey(text, 'mutation_floor') ?? {};
  } catch (error) {
    if (error instanceof ManifestError) throw new RunError(`Cannot read mutation_floor: ${error.message}`);
    throw error;
  }
  if (typeof own !== 'object' || Array.isArray(own)) throw new RunError('mutation_floor must map a risk to a percentage, such as { critical: 80, standard: 60 }.');
  for (const [risk, floor] of Object.entries(own)) {
    if (!Object.hasOwn(FLOORS, risk)) throw new RunError(`mutation_floor names the risk "${risk}". The risks are ${Object.keys(FLOORS).join(', ')}.`);
    if (floor !== null && !(typeof floor === 'number' && floor >= 0 && floor <= 100)) throw new RunError(`mutation_floor.${risk} must be a percentage, got "${floor}".`);
  }
  return { ...FLOORS, ...(own as Record<string, number | null>) };
}

/**
 * The files a pull request changed: its merge commit against the first parent,
 * the base branch as GitHub merged it. Exactly the pull request's change,
 * whatever the base has gained since.
 */
function changedFiles(cwd: string): string[] {
  const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD'], cwd).trim().split(' ').slice(1);
  // At the edge of a shallow checkout git lists no parent.
  if (parents.length < 2) throw new RunError('HEAD is not a merge commit with its parents, so the change cannot be told from the rest. Check out the pull request\'s merge commit (the default of actions/checkout) with fetch-depth: 2.');
  return list(git(['diff', '--name-only', '--no-renames', '-z', parents[0], 'HEAD'], cwd));
}

/**
 * The units to mutate, each with its files, risk and floor, and the ones left
 * out because they hold nothing to mutate. `total` counts every unit.
 */
export function selectUnits({ cwd, root, ignore, scope, extensions, exclude, manifest }: {
  cwd: string;
  root: string;
  ignore: string[];
  scope: string;
  extensions: string[];
  exclude: RegExp[];
  manifest: string;
}): { total: number; selected: SelectedUnit[]; empty: SelectedUnit[] } {
  if (!existsSync(path.resolve(cwd, root))) throw new RunError(`path "${root}" does not exist.`);
  const units = findUnits(cwd, { root, ignore });
  if (units.length === 0) return { total: 0, selected: [], empty: [] };

  const manifestFile = path.join(cwd, manifest);
  const floors = readFloors(existsSync(manifestFile) ? readFileSync(manifestFile, 'utf8') : '');
  let wanted = new Set(units);
  if (scope === 'changed') {
    const owners = changedFiles(cwd).map((file) => ownerOf(file, units)).filter((owner): owner is Owner => owner !== null && ['code', 'tests'].includes(owner.part));
    wanted = new Set(owners.map(({ unit }) => unit));
  }
  const files = new Map([...wanted].map((unit): [Unit, string[]] => [unit, []]));
  for (const file of list(git(['ls-files', '-z'], cwd))) {
    const owner = ownerOf(file, units);
    if (owner?.part !== 'code' || !files.has(owner.unit)) continue;
    if (extensions.some((extension) => file.endsWith(`.${extension}`)) && !exclude.some((pattern) => pattern.test(file))) files.get(owner.unit)!.push(file);
  }
  const chosen = units.filter((unit) => wanted.has(unit)).map((unit) => ({ dir: unit.dir, id: unit.id ?? (unit.dir || '.'), risk: unit.risk ?? 'none', floor: floors[String(unit.risk)] ?? null, files: files.get(unit)! }));
  return { total: units.length, selected: chosen.filter((unit) => unit.files.length > 0), empty: chosen.filter((unit) => unit.files.length === 0) };
}
