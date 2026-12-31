// mode: check and report, on a pull request. Three questions:
//
//   1. Did the job in record mode run? A unit that was there before this pull
//      request and has a blank record says it did not.
//   2. Did one session write both the code and the acceptance tests of a unit
//      in this pull request (rule 8 of the manifesto)? One commit that touches both did, and so did two commits
//      that name the same AI-Session.
//   3. Is the exception for rule 8 in the manifest, if there is one, complete
//      and still running? Then it allows 2.
//
// WHEN A COMMIT NAMES NO SESSION, the answer to 2 is "cannot tell": two commits
// without a session may be one writer or two. That is a warning and a count in
// the summary, never a pass and never a failure. A failure would stop every
// pull request until every tool writes the trailer, and people who write tests
// by hand have no session to name. The `undecided` output lets a caller be
// stricter.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { followMoves, partsChanged, writerOf } from './authorship.ts';
import { partsPresent } from './history.ts';
import { FIELDS, isBlank, parseRecord, readRecord } from './records.ts';
import { ManifestError, readManifestKey, type ManifestMap, type ManifestValue } from '../../lib/manifest.ts';
import { tidy } from '../../lib/text.ts';
import { fileOf, type Unit } from '../../lib/units.ts';
import type { Problem } from '../spec-check/check.ts';
import type { Api } from './github.ts';
import type { ChangedPart, Writer } from './types.ts';

/** A commit that wrote a part of a unit, and who that was. */
interface Wrote {
  sha: string;
  writer: Writer;
}

const RULE = 8;
const NEEDED = ['rule', 'owner', 'reason', 'until'];

const isDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toJSON()?.slice(0, 10) === value;

/**
 * The manifest's exceptions for rule 8: `active` holds each that is complete
 * and whose last day has not passed, with the units it names (`null`: all), and
 * there is a problem for each that is not. An entry without a rule could be
 * this one, so it is a problem too; one for another rule, or for a `gate` that
 * the project has not built, is another check's.
 */
export function readException(text: string, today: string) {
  const problems: string[] = [];
  let entries: ManifestValue;
  try {
    entries = readManifestKey(text, 'exceptions') ?? [];
    if (!Array.isArray(entries)) throw new ManifestError('exceptions is not a list.');
  } catch (error) {
    if (!(error instanceof ManifestError)) throw error;
    return { active: [], problems: [`Cannot read the exceptions: ${error.message}`] };
  }
  const active: { until: string; owner: string; units: string[] | null }[] = [];
  for (const entry of entries as (ManifestMap | null)[]) {
    const value = (key: string) => String(entry?.[key] ?? '').trim();
    if (value('rule') !== '' && Number(value('rule')) !== RULE) continue;
    if (value('rule') === '' && value('gate') !== '') continue;
    const missing = NEEDED.filter((key) => value(key) === '');
    const name = value('rule') === '' ? 'An exception' : `The exception for rule ${RULE}`;
    if (missing.length > 0) problems.push(`${name} has no ${missing.join(' and no ')}. Each one needs ${NEEDED.join(', ')}.`);
    else if (!isDay(value('until'))) problems.push(`${name} ends on "${tidy(value('until'), 40)}", which is not a date such as 2027-03-31.`);
    else if (value('until') < today) problems.push(`${name} ended on ${value('until')}. Follow the rule again and delete the entry, or agree on a new date with its owner.`);
    else active.push({ until: value('until'), owner: tidy(value('owner'), 60), units: entry?.units == null ? null : [entry.units].flat().map(String) });
  }
  return { active, problems };
}

const short = (commits: Wrote[]) => commits.map(({ sha }) => sha.slice(0, 8)).join(', ');

/**
 * Whether one session wrote both parts of a unit: `both` with the commits that
 * show it, `apart`, or `unknown` with why it cannot tell.
 */
export function judge({ code, tests, complete, unexplained }: { code: Wrote[]; tests: Wrote[]; complete: boolean; unexplained?: string }): { verdict: 'both' | 'apart' | 'unknown'; how?: string } {
  const inOne = code.filter((commit) => tests.includes(commit));
  if (inOne.length > 0) return { verdict: 'both', how: `One commit wrote both (${short(inOne)})` };
  for (const commit of code) {
    const same = tests.filter((other) => other.writer.sessions.some((session) => commit.writer.sessions.includes(session)));
    if (same.length > 0) return { verdict: 'both', how: `One session wrote both (${short([commit, ...same])})` };
  }
  const nameless = [...code, ...tests].filter((commit) => commit.writer.sessions.length === 0);
  if (nameless.length > 0) return { verdict: 'unknown', how: `These commits name no AI-Session: ${short(nameless)}` };
  if (!complete) return { verdict: 'unknown', how: 'The pull request is larger than GitHub lists' };
  if (unexplained) return { verdict: 'unknown', how: `${unexplained} changed only in a merge commit` };
  return { verdict: 'apart' };
}

/** A blank record is new, or behind the default branch, or the job never filled it in. */
async function blankRecords({ cwd, units, api, net, defaultBranch }: { cwd: string; units: Unit[]; api: Api; net: Awaited<ReturnType<Api['filesOfPull']>>; defaultBranch: string }) {
  const problems: Problem[] = [];
  const present = partsPresent(cwd, units);
  const added = new Set(net.files.filter((f) => f.added).map((f) => f.file));
  const touched = new Set(net.files.map((f) => f.file));
  for (const unit of units) {
    const { file, exists, broken, record } = readRecord(cwd, unit);
    if (broken) {
      problems.push({ file, title: 'Unreadable record', text: `${file} is not a JSON object.` });
      continue;
    }
    // A part this pull request brings has had no merge yet, so no record.
    const parts = (Object.keys(FIELDS) as (keyof typeof FIELDS)[]).filter((part) => present.get(unit)!.get(part)?.some((f) => !added.has(f)));
    const blank = parts.flatMap((part) => FIELDS[part]).filter((field) => isBlank(record, field));
    if (blank.length === 0) continue;
    if (!touched.has(file)) {
      // Filled in since this branch, or this run's merge commit, was made; or
      // not on the default branch at all, below a pull request in a stack.
      const places = await Promise.all(unit.dirs.map((dir) => api.textOn(defaultBranch, fileOf({ dir }, 'unit.json'))));
      const there = places.filter((text) => text !== null).map(parseRecord);
      if (there.some((other) => other && blank.every((field) => !isBlank(other, field)))) continue;
      if (there.length === 0) {
        const specs = await Promise.all(unit.dirs.map((dir) => api.textOn(defaultBranch, fileOf({ dir }, 'SPEC.md'))));
        if (specs.every((text) => text === null)) continue;
      }
    }
    problems.push({
      file: exists ? file : fileOf(unit, 'SPEC.md'),
      title: 'Blank unit record',
      text:
        `${exists ? `${file} is blank` : `There is no ${file}`} (${blank.join(', ')}), and the unit is older than this pull request: the job that fills it in after a merge did not run.` +
        ' Look at that job on the default branch, or start it by hand there, then run this check again.',
    });
  }
  return problems;
}

/** Runs the check. Returns the problems, what it could not tell, and what an exception allowed. */
export async function checkUnits({ cwd, units, api, pull, manifest, defaultBranch, aiAddresses, today }: {
  cwd: string;
  units: Unit[];
  api: Api;
  pull: number;
  manifest: string;
  defaultBranch: string;
  aiAddresses: string[];
  today: string;
}) {
  const net = await api.filesOfPull(pull);
  followMoves(net.files, units);
  const problems = await blankRecords({ cwd, units, api, net, defaultBranch });
  const undecided: Problem[] = [];
  const allowed: Problem[] = [];
  let apart = 0;

  const manifestFile = path.join(cwd, manifest);
  const exception = existsSync(manifestFile) ? readException(readFileSync(manifestFile, 'utf8'), today) : { active: [], problems: [] };
  for (const text of exception.problems) problems.push({ file: manifest, title: `Exception for rule ${RULE}`, text });

  const changed = partsChanged(net.files, units);
  const candidates = units.filter((unit) => changed.get(unit)?.has('code') && changed.get(unit)!.has('tests'));
  if (candidates.length > 0) {
    const { commits, complete } = await api.commitsOf(pull);
    let whole = complete && net.complete;
    const own: (Wrote & { files: Set<string>; parts: ReturnType<typeof partsChanged> })[] = [];
    for (const commit of commits.filter((c) => !c.merge)) {
      const found = await api.filesOfCommit(commit.sha);
      whole &&= found.complete;
      own.push({ sha: commit.sha, writer: writerOf(commit, aiAddresses), files: new Set(found.files.map((f) => f.file)), parts: partsChanged(found.files, units) });
    }
    for (const unit of candidates) {
      const wrote = (part: ChangedPart) => own.filter((commit) => commit.parts.get(unit)?.has(part));
      const entries = (['code', 'tests'] as const).flatMap((part) => changed.get(unit)!.get(part)!);
      const unexplained = entries.find(({ file }) => !own.some((commit) => commit.files.has(file)))?.file;
      const { verdict, how } = judge({ code: wrote('code'), tests: wrote('tests'), complete: whole, unexplained });
      const file = fileOf(unit, 'SPEC.md');
      const name = unit.id ?? unit.dir;
      const waiver = exception.active.find((entry) => entry.units === null || entry.units.includes(unit.id as string));
      if (verdict === 'apart') apart += 1;
      else if (waiver) {
        allowed.push({ file, title: 'Allowed by an exception', text: `${name}: ${how}. The exception for rule ${RULE} allows it until ${waiver.until} (owner: ${waiver.owner}).` });
      } else if (verdict === 'both') {
        problems.push({
          file,
          title: 'One session wrote the code and its tests',
          text:
            `${name}: ${how}. Have another session write the acceptance tests, from SPEC.md and the contract alone and in commits of its own,` +
            ` or record an exception for rule ${RULE} in ${manifest} with ${NEEDED.join(', ')}.`,
        });
      } else {
        undecided.push({
          file,
          title: 'Cannot tell who wrote the tests',
          text: `${name}: ${how}, so nothing shows whether one session wrote both the code and the acceptance tests. End each commit message with "AI-Session: <an id of the session>".`,
        });
      }
    }
  }
  return { problems, undecided, allowed, judged: { apart, candidates: candidates.length } };
}
