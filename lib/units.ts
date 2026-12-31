// What a unit is, for the actions that work on units: a folder with a SPEC.md,
// and which part of it each file belongs to. spec-check finds and reads the
// specs; this adds the split between what is kept and what is code.
//
//   SPEC.md       spec      kept
//   contract.*    contract  kept, beside SPEC.md
//   unit.json     record    kept, written by tools only
//   acceptance/   tests     kept
//   migrations/   kept      they have run, and are never written again
//   content/      kept      texts, translations and pictures
//   the rest      code      can be deleted and built again; src/, or whatever
//                           layout the folder had before it became a unit
//
// A unit inside another unit's folder owns its files; the outer one does not.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { findSpecs, parseSpec } from '../actions/spec-check/check.ts';

export interface Unit {
  /** Its folder, relative to the repository's root; '' for the root itself. */
  dir: string;
  /** That folder, and the older places a caller has learned of. */
  dirs: string[];
  id: string | null;
  /** As the spec has it: spec-check says when it is none of the risks. */
  risk: string | string[] | null;
}

export type Part = 'spec' | 'record' | 'tests' | 'kept' | 'contract' | 'code';

/** The unit a file belongs to, and what it is there. */
export interface Owner {
  unit: Unit;
  part: Part;
  /** Its path inside the unit's folder. */
  rest: string;
}

const toPosix = (file: string) => file.split(path.sep).join('/');

/**
 * Every unit under `root`, with paths relative to `cwd`, the repository's root,
 * and with forward slashes, as git and GitHub write them. `dirs` starts as the
 * unit's folder; a caller that knows of an older place adds it.
 */
export function findUnits(cwd: string, { root = '.', ignore = [] }: { root?: string; ignore?: string[] } = {}): Unit[] {
  return findSpecs(path.resolve(cwd, root), { cwd, ignore }).map((file) => {
    const { front } = parseSpec(readFileSync(file, 'utf8'));
    const dir = toPosix(path.relative(cwd, path.dirname(file)));
    const id = typeof front?.id === 'string' && front.id !== '' ? front.id : null;
    return { dir, dirs: [dir], id, risk: front?.risk ?? null };
  });
}

/** The path of a file of the unit, relative to the repository's root. */
export const fileOf = (unit: Pick<Unit, 'dir'>, name: string) => (unit.dir === '' ? name : `${unit.dir}/${name}`);

/** Which part of its unit a file is, from its path inside the unit's folder. */
export function partOf(rest: string): Part {
  if (rest === 'SPEC.md') return 'spec';
  if (rest === 'unit.json') return 'record';
  if (rest.startsWith('acceptance/')) return 'tests';
  if (/^(?:migrations|content)\//.test(rest)) return 'kept';
  return /^contract\.[^/]+$/.test(rest) ? 'contract' : 'code';
}

/** The unit a file belongs to, the innermost one, and its part; null outside every unit. */
export function ownerOf(file: string, units: Unit[]): Owner | null {
  let best: { unit: Unit; dir: string } | null = null;
  for (const unit of units) {
    for (const dir of unit.dirs) {
      if ((dir === '' || file.startsWith(`${dir}/`)) && (best === null || dir.length > best.dir.length)) best = { unit, dir };
    }
  }
  if (best === null) return null;
  const rest = best.dir === '' ? file : file.slice(best.dir.length + 1);
  return { unit: best.unit, part: partOf(rest), rest };
}
