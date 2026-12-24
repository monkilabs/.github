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
import { followMoves, joinNames, partsChanged, writerOf } from './authorship.mjs';
import { InputError } from './config.mjs';
import { broughtBy, mainline, partsPresent, pushedCommits, textAt } from './history.mjs';
import { FIELDS, getField, isBlank, parseRecord, readRecord, setField, specHash, writeRecord } from './records.mjs';

const OUR_FIELDS = Object.values(FIELDS).flat();

/** Whether a commit changed the fields this action writes, and not only a score beside them. */
function wroteRecord(cwd, commit, { file, from }) {
  const fields = (at, name) => {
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
function findStale(cwd, states) {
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
async function sourceOf(cwd, api, commit) {
  const number = await api.pullOf(commit.sha, commit.subject);
  if (number === null) return { commits: broughtBy(cwd, commit), complete: true };
  const { commits, complete } = await api.commitsOf(number);
  const source = { commits: [], complete };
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
export async function recordUnits({ cwd, units, api, before, aiAddresses }) {
  const present = partsPresent(cwd, units);
  const states = units.map((unit) => {
    const blank = new Set();
    const { file, broken, record } = readRecord(cwd, unit);
    if (broken) throw new InputError(`${file} is not a JSON object. Correct it, and the next run fills it in.`);
    if (unit.id === null) throw new InputError(`The SPEC.md beside ${file} has no id, so its record would name no unit.`);
    const open = new Set(['code', 'tests'].filter((part) => present.get(unit).has(part)));
    for (const part of open) if (FIELDS[part].some((field) => isBlank(record, field))) blank.add(part);
    return { unit, file, record, blank, open, fresh: true, stale: new Map() };
  });
  findStale(cwd, states);

  const pushed = pushedCommits(cwd, before);
  const sources = new Map();
  const results = [];
  for (const { unit, file, record, blank, stale } of states) {
    const changes = [];
    const set = (field, value) => {
      if (getField(record, field) === value) return;
      changes.push({ field, was: getField(record, field), now: value });
      setField(record, field, value);
    };
    set('spec', specHash(cwd, unit));
    for (const [part, { commit, fresh }] of stale) {
      if (!sources.has(commit.sha)) sources.set(commit.sha, await sourceOf(cwd, api, commit));
      const { commits, complete } = sources.get(commit.sha);
      const wrote = (name) => commits.filter((c) => partsChanged(c.files, units).get(unit)?.has(name));
      // The empty test file of a new unit counts only while there is no other.
      const writers = (wrote(part).length > 0 || part !== 'tests' ? wrote(part) : wrote('shell')).map((c) => writerOf(c, aiAddresses));
      const unnamed = pushed.has(commit.sha) || (fresh && !blank.has(part)) ? 'person' : 'unknown';
      const names = writers.flatMap(({ models }) => (models.length > 0 ? models : [unnamed]));
      // Changed in a merge commit, or past the end of GitHub's list.
      if (writers.length === 0 || !complete) names.push('unknown');
      const values = {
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
