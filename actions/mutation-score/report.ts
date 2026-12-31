// Reads mutation-testing reports in the schema the Stryker family and other
// tools share (mutation-testing-elements): files, each with its mutants, each
// with a status. Scores are counted as those tools count them.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { RunError, type SelectedUnit } from './select.ts';

type Result = 'killed' | 'survived' | 'uncovered' | 'left out' | 'pending';

interface Mutant {
  result: Result;
  line: number;
  mutator: string;
  replacement: string;
}

/** A mutant as a report has it, before anything of it was checked. */
interface RawMutant {
  status?: string;
  location?: { start?: { line?: unknown } };
  mutatorName?: unknown;
  replacement?: unknown;
  description?: unknown;
}

export interface ScoredUnit extends SelectedUnit {
  killed: number;
  survived: number;
  uncovered: number;
  pending: number;
  score: number | null;
  /** Whether the score is under the floor. */
  below: boolean;
  survivors: (Mutant & { file: string })[];
}

// What a status says about the tests. A mutant that did not compile, crashed
// on its own or was ignored says nothing, and stays out of the score.
const STATUS: Record<string, Result> = {
  Killed: 'killed',
  Timeout: 'killed',
  Survived: 'survived',
  NoCoverage: 'uncovered',
  CompileError: 'left out',
  RuntimeError: 'left out',
  Ignored: 'left out',
  Pending: 'pending',
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The mutants of one report, by the file they are in, relative to `cwd`. A tool
 * that ran in a package names files from there, and says where it was in
 * projectRoot.
 */
function readReport(name: string, cwd: string): Map<string, Mutant[]> {
  let report: { files?: unknown; projectRoot?: unknown } | null;
  try {
    report = JSON.parse(readFileSync(path.resolve(cwd, name), 'utf8'));
  } catch (error) {
    throw new RunError(`The report ${name} cannot be read: ${(error as Error).message}`);
  }
  if (!isObject(report?.files)) throw new RunError(`The report ${name} has no "files": it is not a mutation-testing report.`);
  const top = realpathSync(cwd);
  let root = typeof report.projectRoot === 'string' && path.isAbsolute(report.projectRoot) ? report.projectRoot : top;
  if (existsSync(root)) root = realpathSync(root);
  // Written in a container, say, where the checkout had another path.
  if (path.relative(top, root).startsWith('..')) root = top;
  const byFile = new Map<string, Mutant[]>();
  for (const [key, entry] of Object.entries(report.files as Record<string, { mutants?: RawMutant[] } | null>)) {
    if (!Array.isArray(entry?.mutants)) throw new RunError(`The report ${name} lists no mutants for ${key}.`);
    const mutants = entry.mutants.map((mutant): Mutant => {
      const result = Object.hasOwn(STATUS, mutant?.status as string) ? STATUS[mutant.status as string] : null;
      if (result === null) throw new RunError(`The report ${name} has a mutant in ${key} with the status "${mutant?.status}", which the schema does not know.`);
      return { result, line: Number(mutant.location?.start?.line) || 1, mutator: String(mutant.mutatorName ?? ''), replacement: String(mutant.replacement ?? mutant.description ?? '') };
    });
    byFile.set(path.relative(top, path.resolve(root, key)).split(path.sep).join('/'), mutants);
  }
  return byFile;
}

/** Each selected unit with its counts, score and surviving mutants. `score` is null when no mutant of it was tested. */
export function scoreUnits(units: SelectedUnit[], reports: string[], cwd: string): { scored: ScoredUnit[]; tested: number } {
  const mutants = new Map(reports.flatMap((name) => [...readReport(name, cwd)]));
  const scored = units.map((unit) => {
    const own = unit.files.flatMap((file) => (mutants.get(file) ?? []).map((mutant) => ({ file, ...mutant })));
    const count = (result: Result) => own.filter((mutant) => mutant.result === result).length;
    const counts = { killed: count('killed'), survived: count('survived'), uncovered: count('uncovered'), pending: count('pending') };
    const valid = counts.killed + counts.survived + counts.uncovered;
    const score = valid === 0 ? null : (100 * counts.killed) / valid;
    return {
      ...unit,
      ...counts,
      score,
      below: score !== null && unit.floor !== null && score < unit.floor,
      survivors: own.filter(({ result }) => result === 'survived' || result === 'uncovered').sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1)),
    };
  });
  return { scored, tested: [...mutants.values()].flat().length };
}
