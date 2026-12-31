// mode: record. Brings each unit's record up to the default branch's history.
//
// IT COMPARES, IT DOES NOT COUNT ON HAVING RUN. For each unit it looks for the
// last merge that changed the unit's code, and the last one that changed its
// acceptance tests, and asks whether the record was written after them. So it
// covers the push that started the run, and also a push whose run was
// cancelled, failed or lost a race. A record that is up to date costs no API
// call, and a second run changes nothing.
//
// A BLANK RECORD OF AN OLDER UNIT is filled from history. A commit from this
// push that names no model is a person's: the repository runs this job, so
// naming the model is the rule. A commit from before it is "unknown" instead.
// Nobody had asked for a name then, so its absence says nothing.
import { followMoves, joinNames, partsChanged, writerOf } from './authorship.ts';
import { InputError } from './config.ts';
import { broughtBy, mainline, partsPresent, pushedCommits, textAt } from './history.ts';
import { FIELDS, getField, isBlank, parseRecord, readRecord, setField, specHash, writeRecord, type UnitRecord } from './records.ts';
import type { Unit } from '../../lib/units.ts';
import type { Api } from './github.ts';
import type { ChangedFile, ChangedPart, CommitWithFiles, MainlineCommit } from './types.ts';

/** The parts whose writers a record names. */
type WrittenPart = 'code' | 'tests';

/** A unit on the way back through the history. */
interface State {
  unit: Unit;
  file: string;
  record: UnitRecord;
  /** The parts the record says nothing about. */
  blank: Set<WrittenPart>;
  /** The parts whose last commit is still to be found. */
  open: Set<WrittenPart>;
  fresh: boolean;
  stale: Map<WrittenPart, { commit: MainlineCommit; fresh: boolean }>;
}

/** A record this run filled in, and what it changed there. */
export interface RecordedUnit {
  unit: Unit;
  file: string;
  record: UnitRecord;
  changes: { field: string; was: unknown; now: string }[];
}

const OUR_FIELDS = Object.values(FIELDS).flat();

/** Whether a commit changed the fields this action writes, and not only a score beside them. */
function wroteRecord(cwd: string, commit: MainlineCommit, { file, from }: ChangedFile): boolean {
  const fields = (at: string, name: string) => {
    const text = at ? textAt(cwd, at, name) : null;
    const record = text === null ? null : parseRecord(text);
    return JSON.stringify(OUR_FIELDS.map((field) => getField(record, field)));
  };
  return fields(commit.sha, file) !== fields(commit.parent, from ?? file);
}

/**
 * For each unit, the parts whose record is out of date or blank, with the
 * commit that last changed each. `fresh`: no record was written since.
 */
function findStale(cwd: string, states: State[]) {
  const units = states.map((state) => state.unit);
  for (const commit of mainline(cwd)) {
    const open = states.filter((state) => state.open.size > 0);
    if (open.length === 0) return;
    followMoves(commit.files, units);
    const changed = partsChanged(commit.files, units);
    for (const state of open) {
      const parts = changed.get(state.unit);
      if (!parts) continue;
      for (const part of state.open) {
        if (!parts.has(part)) continue;
        state.stale.set(part, { commit, fresh: state.fresh });
        state.open.delete(part);
      }
      if (state.open.size > 0 && parts.get('record')?.some((entry) => wroteRecord(cwd, commit, entry))) {
        state.fresh = false;
        for (const part of state.open) if (!state.blank.has(part)) state.open.delete(part);
      }
    }
  }
  for (const { unit, open } of states) {
    if (open.size > 0) throw new InputError(`Found no commit that wrote the ${[...open].join(' and ')} of ${unit.dir || 'the unit at the root'}. Is this checkout's history complete?`);
  }
}

/** Who wrote what a commit of the default branch brought: its pull request's own commits, or the commit's when it has none. */
async function sourceOf(cwd: string, api: Api, commit: MainlineCommit): Promise<{ commits: CommitWithFiles[]; complete: boolean }> {
  const number = await api.pullOf(commit.sha, commit.subject);
  if (number === null) return { commits: broughtBy(cwd, commit), complete: true };
  const { commits, complete } = await api.commitsOf(number);
  const source = { commits: [] as CommitWithFiles[], complete };
  // A merge commit's files are what the other branch changed, not what
  // whoever merged it wrote.
  for (const own of commits.filter((c) => !c.merge)) {
    const files = await api.filesOfCommit(own.sha);
    source.commits.push({ ...own, files: files.files });
    source.complete &&= files.complete;
  }
  return source;
}

/** Fills in every record that is behind; returns what changed, one entry per unit. */
export async function recordUnits({ cwd, units, api, before, aiAddresses }: { cwd: string; units: Unit[]; api: Api; before: string; aiAddresses: string[] }): Promise<RecordedUnit[]> {
  const present = partsPresent(cwd, units);
  const states = units.map((unit): State => {
    const blank = new Set<WrittenPart>();
    const { file, broken, record } = readRecord(cwd, unit);
    if (broken) throw new InputError(`${file} is not a JSON object. Correct it, and the next run fills it in.`);
    if (unit.id === null) throw new InputError(`The SPEC.md beside ${file} has no id, so its record would name no unit.`);
    const open = new Set((['code', 'tests'] as const).filter((part) => present.get(unit)!.has(part)));
    for (const part of open) if (FIELDS[part].some((field) => isBlank(record, field))) blank.add(part);
    return { unit, file, record, blank, open, fresh: true, stale: new Map() };
  });
  findStale(cwd, states);

  const pushed = pushedCommits(cwd, before);
  const sources = new Map<string, Awaited<ReturnType<typeof sourceOf>>>();
  const results: RecordedUnit[] = [];
  for (const { unit, file, record, blank, stale } of states) {
    const changes: RecordedUnit['changes'] = [];
    const set = (field: string, value: string) => {
      if (getField(record, field) === value) return;
      changes.push({ field, was: getField(record, field), now: value });
      setField(record, field, value);
    };
    set('spec', specHash(cwd, unit));
    for (const [part, { commit, fresh }] of stale) {
      if (!sources.has(commit.sha)) sources.set(commit.sha, await sourceOf(cwd, api, commit));
      const { commits, complete } = sources.get(commit.sha)!;
      const wrote = (name: ChangedPart) => commits.filter((c) => partsChanged(c.files, units).get(unit)?.has(name));
      // The empty test file of a new unit counts only while there is no other.
      const writers = (wrote(part).length > 0 || part !== 'tests' ? wrote(part) : wrote('shell')).map((c) => writerOf(c, aiAddresses));
      const unnamed = pushed.has(commit.sha) || (fresh && !blank.has(part)) ? 'person' : 'unknown';
      const names = writers.flatMap(({ models }) => (models.length > 0 ? models : [unnamed]));
      // Changed in a merge commit, or past the end of GitHub's list.
      if (writers.length === 0 || !complete) names.push('unknown');
      const values: Record<string, string> = {
        'built.model': joinNames(names),
        'built.tool': joinNames(writers.flatMap(({ tools }) => tools)) || 'unknown',
        'built.date': commit.day,
        acceptance_tests_by: joinNames(names),
      };
      for (const field of FIELDS[part]) if (fresh || isBlank(record, field)) set(field, values[field]);
    }
    if (changes.length > 0) results.push({ unit, file, record, changes });
  }
  // All at once, after the last answer from GitHub: a run that fails writes nothing.
  for (const { file, record } of results) writeRecord(cwd, file, record);
  return results;
}
