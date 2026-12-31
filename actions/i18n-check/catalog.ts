// Reads next-intl message catalogs in either of the layouts next-intl documents:
//
//   one file per locale        messages/en.json, messages/de.json
//   a folder per locale        messages/en/common.json, messages/en/auth.json
//
// In the folder layout each file is a namespace named for its path inside the
// locale's folder: en/common.json holds `common.*`, en/app/home.json holds
// `app.home.*`.
//
// Every message is keyed by its dot path, as next-intl addresses it, with the
// file and line it came from so a problem can be annotated where it is. The
// lines come from a scan of the JSON text, which also finds a key written
// twice in one object: JSON.parse keeps the last and drops the first without
// a word, so an edit to the first copy never shows.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** A catalog problem that is not about one message: unreadable JSON, a missing folder. */
export class CatalogError extends Error {}

/** A message as the file has it, which may be no text at all. */
export interface Message {
  value: unknown;
  file: string;
  line: number;
}

/** A key, and where it is written. */
interface Place {
  key: string;
  file: string;
  line: number;
}

export interface Catalog {
  locale: string;
  /** Its file, or its folder. */
  file: string;
  messages: Map<string, Message>;
  namespaces: Set<string>;
  duplicates: Place[];
  /** Keys with a dot in their name. */
  dotted: Place[];
}

/**
 * Line numbers of every key path in a JSON document, and the keys written
 * twice in one object. Assumes the text is valid JSON (JSON.parse has already
 * accepted it).
 */
export function scanJson(text: string) {
  const lines = new Map<string, number>();
  const duplicates: { path: string[]; line: number }[] = [];
  let i = 0;
  let line = 1;
  const space = () => {
    while (i < text.length) {
      const c = text[i];
      if (c === '\n') line += 1;
      else if (c !== ' ' && c !== '\t' && c !== '\r') break;
      i += 1;
    }
  };
  const string = (): string => {
    const start = i;
    i += 1;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i += 1;
    return JSON.parse(text.slice(start, i));
  };
  const value = (pathSoFar: string[]) => {
    space();
    const c = text[i];
    if (c === '{') {
      i += 1;
      const seen = new Map<string, number>();
      space();
      if (text[i] === '}') {
        i += 1;
        return;
      }
      for (;;) {
        space();
        const keyLine = line;
        const key = string();
        const keyPath = [...pathSoFar, key];
        // JSON.parse keeps the last copy, so the earlier one is the one lost.
        if (seen.has(key)) duplicates.push({ path: keyPath, line: seen.get(key)! });
        seen.set(key, keyLine);
        lines.set(JSON.stringify(keyPath), keyLine);
        space();
        i += 1; // the colon
        value(keyPath);
        space();
        if (text[i] === ',') {
          i += 1;
          continue;
        }
        i += 1; // the closing brace
        return;
      }
    }
    if (c === '[') {
      i += 1;
      space();
      if (text[i] === ']') {
        i += 1;
        return;
      }
      for (;;) {
        value(pathSoFar);
        space();
        if (text[i] === ',') {
          i += 1;
          continue;
        }
        i += 1;
        return;
      }
    }
    if (c === '"') {
      string();
      return;
    }
    while (i < text.length && !',}] \t\r\n'.includes(text[i])) i += 1;
  };
  value([]);
  return { lines, duplicates };
}

function readJson(file: string) {
  let text = readFileSync(file, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new CatalogError(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new CatalogError(`${file} must hold a JSON object of messages.`);
  }
  return { data, ...scanJson(text) };
}

/**
 * Adds one parsed file to a catalog: every leaf under `prefix`, with its line.
 * An array is a leaf: next-intl reads one only through t.raw.
 */
function addFile(catalog: Catalog, file: string, prefix: string[]) {
  const { data, lines, duplicates } = readJson(file);
  for (const dup of duplicates) {
    catalog.duplicates.push({ key: [...prefix, ...dup.path].join('.'), file, line: dup.line });
  }
  const walk = (node: Record<string, unknown>, keyPath: string[]) => {
    for (const [key, value] of Object.entries(node)) {
      const here = [...keyPath, key];
      const id = [...prefix, ...here].join('.');
      const line = lines.get(JSON.stringify(here)) ?? 1;
      if (key.includes('.')) catalog.dotted.push({ key: id, file, line });
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        catalog.namespaces.add(id);
        walk(value as Record<string, unknown>, here);
        continue;
      }
      if (catalog.messages.has(id)) {
        catalog.duplicates.push({ key: id, file, line });
        continue;
      }
      catalog.messages.set(id, { value, file, line });
    }
  };
  walk(data, []);
}

function emptyCatalog(locale: string, file: string): Catalog {
  return { locale, file, messages: new Map(), namespaces: new Set(), duplicates: [], dotted: [] };
}

function jsonFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...jsonFilesUnder(full));
    else if (entry.endsWith('.json')) out.push(full);
  }
  return out;
}

/**
 * Every locale's catalog under `dir`, in whichever layout the source locale
 * uses. `locales` has them by their name.
 */
export function loadCatalogs(dir: string, sourceLocale: string): { layout: 'file' | 'folder'; locales: Map<string, Catalog> } {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new CatalogError(`${dir} is not a directory.`);
  }
  const asFile = path.join(dir, `${sourceLocale}.json`);
  const asFolder = path.join(dir, sourceLocale);
  const hasFile = existsSync(asFile);
  const hasFolder = existsSync(asFolder) && statSync(asFolder).isDirectory();
  if (hasFile && hasFolder) {
    throw new CatalogError(`${dir} has both ${sourceLocale}.json and a ${sourceLocale}/ folder; keep one layout.`);
  }
  if (!hasFile && !hasFolder) {
    throw new CatalogError(`${dir} has neither ${sourceLocale}.json nor a ${sourceLocale}/ folder for the source locale.`);
  }
  const locales = new Map<string, Catalog>();
  if (hasFile) {
    for (const entry of readdirSync(dir).sort()) {
      const full = path.join(dir, entry);
      if (!entry.endsWith('.json') || statSync(full).isDirectory()) continue;
      const locale = entry.slice(0, -'.json'.length);
      const catalog = emptyCatalog(locale, full);
      addFile(catalog, full, []);
      locales.set(locale, catalog);
    }
    return { layout: 'file', locales };
  }
  for (const entry of readdirSync(dir).sort()) {
    const folder = path.join(dir, entry);
    if (!statSync(folder).isDirectory()) continue;
    const files = jsonFilesUnder(folder);
    if (files.length === 0) continue;
    const catalog = emptyCatalog(entry, folder);
    for (const file of files) {
      const namespace = path.relative(folder, file).slice(0, -'.json'.length).split(path.sep);
      addFile(catalog, file, namespace);
    }
    locales.set(entry, catalog);
  }
  return { layout: 'folder', locales };
}
