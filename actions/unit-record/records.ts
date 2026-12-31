// unit.json: reading it, telling which of its fields are blank, and writing
// it. The fields this action answers for are the spec's hash, who built the
// code with which tool and when, and who wrote the acceptance tests. The rest
// (such as the scores) is other tools' and stays as it is.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileOf, type Unit } from '../../lib/units.ts';

/** What a unit.json holds. Other tools keep fields of their own in it. */
export type UnitRecord = Record<string, unknown>;

/** A unit's record from the checkout, or the news that its file holds none. */
type RecordFile = { file: string; exists: boolean; broken: false; record: UnitRecord } | { file: string; exists: true; broken: true; record: null };

/** The fields that say who made each part. */
export const FIELDS: Record<'spec' | 'code' | 'tests', string[]> = { spec: ['spec'], code: ['built.model', 'built.tool', 'built.date'], tests: ['acceptance_tests_by'] };

const isObject = (value: unknown): value is UnitRecord => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A record with nothing filled in, as the unit generator writes it. */
const emptyRecord = (id: string | null): UnitRecord => ({
  id,
  spec: null,
  built: { model: null, tool: null, date: null },
  acceptance_tests_by: null,
  strength: null,
  parts: { tests: null, requirements: null, production: null, structure: null, rebuild: null },
});

export const getField = (record: UnitRecord | null, field: string): unknown => field.split('.').reduce<unknown>((value, key) => (isObject(value) ? value[key] : undefined), record) ?? null;

export function setField(record: UnitRecord, field: string, value: unknown) {
  const keys = field.split('.');
  const last = keys.pop()!;
  let at = record;
  for (const key of keys) {
    if (!isObject(at[key])) at[key] = {};
    at = at[key] as UnitRecord;
  }
  at[last] = value;
}

/** A field nobody filled in: missing, null or empty text. */
export const isBlank = (record: UnitRecord | null, field: string) => ([null, ''] as unknown[]).includes(getField(record, field));

/** The record a text holds, or null when it holds none. */
export function parseRecord(text: string): UnitRecord | null {
  try {
    const record: unknown = JSON.parse(text);
    return isObject(record) ? record : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** A unit's record from the checkout. No file is an empty record; a file that holds none is `broken`. */
export function readRecord(cwd: string, unit: Unit): RecordFile {
  const file = fileOf(unit, 'unit.json');
  const stat = lstatSync(path.join(cwd, file), { throwIfNoEntry: false });
  if (!stat) return { file, exists: false, broken: false, record: emptyRecord(unit.id) };
  // A link would have the record written wherever it points.
  const record = stat.isFile() ? parseRecord(readFileSync(path.join(cwd, file), 'utf8')) : null;
  return { file, exists: true, broken: record === null, record } as RecordFile;
}

/** Replaces the file by a rename, so a run stopped mid-write leaves the old record or the new one. */
export function writeRecord(cwd: string, file: string, record: UnitRecord) {
  const target = path.join(cwd, file);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(temporary, target);
}

/** The spec's hash, over the file's bytes. */
export const specHash = (cwd: string, unit: Unit) => `sha256:${createHash('sha256').update(readFileSync(path.join(cwd, fileOf(unit, 'SPEC.md')))).digest('hex')}`;
