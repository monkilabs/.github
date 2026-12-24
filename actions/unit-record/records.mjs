// unit.json: reading it, telling which of its fields are blank, and writing
// it. The fields this action answers for are the spec's hash, who built the
// code with which tool and when, and who wrote the acceptance tests. The rest
// (the scores, the generator, edited_by_hand) is other tools' and stays as
// it is.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileOf } from '../../lib/units.mjs';

/** The fields that say who made each part. */
export const FIELDS = { spec: ['spec'], code: ['built.model', 'built.tool', 'built.date'], tests: ['acceptance_tests_by'] };

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A record with nothing filled in, as the unit generator writes it. */
const emptyRecord = (id) => ({
  id,
  spec: null,
  built: { model: null, tool: null, date: null, generator: null, edited_by_hand: null },
  acceptance_tests_by: null,
  strength: null,
  parts: { tests: null, requirements: null, production: null, structure: null, rebuild: null },
});

export const getField = (record, field) => field.split('.').reduce((value, key) => (isObject(value) ? value[key] : undefined), record) ?? null;

export function setField(record, field, value) {
  const keys = field.split('.');
  const last = keys.pop();
  let at = record;
  for (const key of keys) {
    if (!isObject(at[key])) at[key] = {};
    at = at[key];
  }
  at[last] = value;
}

/** A field nobody filled in: missing, null or empty text. */
export const isBlank = (record, field) => [null, ''].includes(getField(record, field));

/** The record a text holds, or null when it holds none. */
export function parseRecord(text) {
  try {
    const record = JSON.parse(text);
    return isObject(record) ? record : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** A unit's record from the checkout. No file is an empty record; a file that holds none is `broken`. */
export function readRecord(cwd, unit) {
  const file = fileOf(unit, 'unit.json');
  const stat = lstatSync(path.join(cwd, file), { throwIfNoEntry: false });
  if (!stat) return { file, exists: false, broken: false, record: emptyRecord(unit.id) };
  // A link would have the record written wherever it points.
  const record = stat.isFile() ? parseRecord(readFileSync(path.join(cwd, file), 'utf8')) : null;
  return { file, exists: true, broken: record === null, record };
}

/** Replaces the file by a rename, so a run stopped mid-write leaves the old record or the new one. */
export function writeRecord(cwd, file, record) {
  const target = path.join(cwd, file);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(temporary, target);
}

/** The spec's hash, over the file's bytes. */
export const specHash = (cwd, unit) => `sha256:${createHash('sha256').update(readFileSync(path.join(cwd, fileOf(unit, 'SPEC.md')))).digest('hex')}`;
