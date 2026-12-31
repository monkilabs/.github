// Which catalog keys the code reads, found by a static scan of next-intl calls:
//
//   const t = useTranslations('ns')                     t('key') reads ns.key
//   const t = await getTranslations('ns')               t.rich('key'), t.markup, t.raw, t.has
//   const t = await getTranslations({ locale, namespace: 'ns' })
//   const t = useTranslations()                         t('ns.key') reads ns.key
//
// It is a scan, not a compiler, so it errs in the direction that is safe for
// each report:
//   - For keys the code reads that the catalog lacks, only a literal key on a
//     translator whose namespace is a literal counts, never t.has (it exists to
//     ask about a key that may be missing), and commented-out code is skipped.
//   - For keys nothing reads, anything that may read a key counts as reading
//     it: any string literal in a file that opens a translator (keys are often
//     kept in a lookup table and passed as t(table[x])), the literal prefix of a
//     computed key (`t(\`plans.${id}\`)` may read any plans.* key), and the whole
//     namespace of a translator read with a variable or handed to other code.
//     Over-counting only hides a dead key; it never reports a live one.
// A translator opened with a computed namespace is not followed, apart from
// the literal head of a template (`useTranslations(\`legal.${page}\`)` may read
// any legal.* key).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** A key read with a literal. */
interface Read {
  /** The translator's name in the code. */
  name: string;
  /** The namespaces that name may hold. */
  namespaces: string[];
  key: string;
  /** rich, markup, raw or has; '' for a plain call. */
  method: string;
  line: number;
}

type ReadInFile = Read & { file: string };

export interface Usage {
  used: Set<string>;
  reads: ReadInFile[];
  dynamicPrefixes: Set<string>;
}

const CODE_FILE = /\.[cm]?[jt]sx?$/;
// Tests, stories and mocks read keys from fixtures, not from the catalog.
const SKIPPED_FILE = /\.(?:test|spec|stories)\.[cm]?[jt]sx?$/;
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '__tests__', '__mocks__', '__fixtures__']);

/** Source files under `dir` that can read a key. Hidden folders (.next, .git) are skipped. */
export function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    if (SKIPPED_DIRS.has(entry) || entry.startsWith('.')) continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full));
    else if (CODE_FILE.test(entry) && !SKIPPED_FILE.test(entry)) out.push(full);
  }
  return out;
}

/**
 * The code with its comments blanked out, newlines kept so line numbers hold.
 * Strings are skipped so `'https://example.com'` survives; a quote or backslash outside
 * one (a regex literal) can mislead it, but a ' or " string never runs past
 * its line, so a misreading stays on one line.
 */
export function stripComments(code: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < code.length) {
    const c = code[i];
    if (quote) {
      out += c;
      if (c === '\\' && i + 1 < code.length) {
        out += code[i + 1];
        i += 2;
        continue;
      }
      if (c === quote || (c === '\n' && quote !== '`')) quote = null;
      i += 1;
      continue;
    }
    if (c === '\\' && i + 1 < code.length) {
      out += c + code[i + 1];
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === '/' && code[i + 1] === '/') {
      while (i < code.length && code[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end < 0 ? code.length : end + 2;
      out += code.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

const DECLARATION = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:useTranslations|getTranslations|createTranslator)\s*\(\s*/g;
const LITERAL_ARG = /^(['"])((?:(?!\1)[^\\\n])*)\1\s*([,)+])/;
const TEMPLATE_ARG = /^`([^`$\\]*)(\$\{|`)/;
const VARIABLE_ARG = /^([A-Za-z_$][\w$.]*)\s*[,)]/;
const NOT_A_KEY_VARIABLE = new Set(['true', 'false', 'null', 'undefined']);
// Any other string literal that could be a key or the end of one.
const STRING_LITERAL = /(['"])([A-Za-z][\w.-]*)\1/g;
// A hook's dependency list, `[t, locale]`: naming a translator there hands it to no one.
const IDENTIFIER_LIST = /\[\s*[\w$.]+(?:\s*,\s*[\w$.]+)*\s*,?\s*\]/g;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const join = (ns: string, key: string) => (ns ? `${ns}.${key}` : key);
const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length;

/**
 * What a translator was opened with, and how many characters of its argument
 * that took: { namespace } for a literal one, { prefix } for a template, or
 * null for one the scan cannot follow.
 */
function readNamespace(rest: string): { namespace: string; length: number } | { prefix: string; length: number } | null {
  if (rest.startsWith(')')) return { namespace: '', length: 0 };
  const literal = /^(['"])([^'"\n]*)\1/.exec(rest);
  if (literal) return { namespace: literal[2], length: literal[0].length };
  const template = TEMPLATE_ARG.exec(rest);
  if (template) {
    const length = template[0].length;
    return template[2] === '`' ? { namespace: template[1], length } : { prefix: template[1], length };
  }
  if (rest.startsWith('{')) {
    const object = /^\{[^}]*\}?/.exec(rest)![0];
    const length = object.length;
    const named = /\bnamespace\s*:\s*(['"])([^'"\n]*)\1/.exec(object);
    if (named) return { namespace: named[2], length };
    const computed = /\bnamespace\s*:\s*`([^`$\\]*)\$\{/.exec(object);
    if (computed) return { prefix: computed[1], length };
    if (/\bnamespace\b/.test(object)) return null;
    return { namespace: '', length };
  }
  return null;
}

/**
 * The keys one file reads.
 *  - used: full keys read with a literal, plus every string literal of the file
 *    joined to each of its namespaces (for the unused report only).
 *  - reads: each literal read, for the unknown-key report: the translator's
 *    name, the namespaces it may hold, the key, the method and the line.
 *  - dynamicPrefixes: key prefixes read with computed keys; '' is every key.
 */
export function scanSource(content: string): { used: Set<string>; reads: Read[]; dynamicPrefixes: Set<string> } {
  const code = stripComments(content);
  const used = new Set<string>();
  const reads: Read[] = [];
  const dynamicPrefixes = new Set<string>();

  // One name can hold different namespaces in different functions of a file
  // (`t` in generateMetadata and in the page), so keep all of them. `known`
  // holds the spans of the declarations and literal reads: their literals
  // belong to one namespace and must not count for the file's others.
  const namespacesOf = new Map<string, Set<string>>();
  const known: [start: number, end: number][] = [];
  for (const match of code.matchAll(DECLARATION)) {
    const at = match.index + match[0].length;
    const opened = readNamespace(code.slice(at, at + 500));
    if (!opened) continue;
    known.push([match.index, at + opened.length]);
    if ('prefix' in opened) {
      dynamicPrefixes.add(opened.prefix);
      continue;
    }
    if (!namespacesOf.has(match[1])) namespacesOf.set(match[1], new Set());
    namespacesOf.get(match[1])!.add(opened.namespace);
  }
  if (namespacesOf.size === 0) return { used, reads, dynamicPrefixes };

  for (const [name, namespaces] of namespacesOf) {
    const call = new RegExp(`(?<![\\w$.])${escapeRegExp(name)}(?:\\.(rich|markup|raw|has))?\\(\\s*`, 'g');
    for (const match of code.matchAll(call)) {
      const method = match[1] ?? '';
      const at = match.index + match[0].length;
      const rest = code.slice(at, at + 500);
      const literal = LITERAL_ARG.exec(rest);
      if (literal) {
        known.push([match.index, at + literal[0].length]);
        if (literal[3] === '+') {
          for (const ns of namespaces) dynamicPrefixes.add(join(ns, literal[2]));
          continue;
        }
        for (const ns of namespaces) used.add(join(ns, literal[2]));
        reads.push({ name, namespaces: [...namespaces], key: literal[2], method, line: lineAt(code, match.index) });
        continue;
      }
      const template = TEMPLATE_ARG.exec(rest);
      if (template) {
        if (template[2] === '`') {
          for (const ns of namespaces) used.add(join(ns, template[1]));
          reads.push({ name, namespaces: [...namespaces], key: template[1], method, line: lineAt(code, match.index) });
        } else {
          for (const ns of namespaces) dynamicPrefixes.add(join(ns, template[1]));
        }
        continue;
      }
      const variable = VARIABLE_ARG.exec(rest);
      if (variable && !NOT_A_KEY_VARIABLE.has(variable[1])) {
        for (const ns of namespaces) dynamicPrefixes.add(ns ? `${ns}.` : '');
      }
    }
    // Handed to other code, as an argument (`format(err, t)`, `useRef(t)`) or
    // a prop (`t={t}`): the keys that code reads are out of this file's sight.
    const handedOn = new RegExp(`[(,]\\s*${escapeRegExp(name)}\\s*[,)]|=\\{\\s*${escapeRegExp(name)}\\s*\\}`);
    if (handedOn.test(code.replace(IDENTIFIER_LIST, '[]'))) {
      for (const ns of namespaces) dynamicPrefixes.add(ns ? `${ns}.` : '');
    }
  }

  let others = '';
  let from = 0;
  for (const [start, end] of known.sort((a, b) => a[0] - b[0])) {
    if (start > from) others += code.slice(from, start);
    from = Math.max(from, end);
  }
  others += code.slice(from);
  const allNamespaces = new Set([...namespacesOf.values()].flatMap((set) => [...set]));
  for (const match of others.matchAll(STRING_LITERAL)) {
    for (const ns of allNamespaces) used.add(join(ns, match[2]));
  }
  return { used, reads, dynamicPrefixes };
}

/** Scans every file under the given directories. */
export function collectUsage(dirs: string[]): Usage {
  const usage: Usage = { used: new Set(), reads: [], dynamicPrefixes: new Set() };
  for (const dir of dirs) {
    for (const file of listSourceFiles(dir)) {
      const found = scanSource(readFileSync(file, 'utf8'));
      for (const key of found.used) usage.used.add(key);
      for (const prefix of found.dynamicPrefixes) usage.dynamicPrefixes.add(prefix);
      for (const read of found.reads) usage.reads.push({ ...read, file });
    }
  }
  return usage;
}

/** Literal reads of keys the catalog has neither as a message nor, for t.raw, as a namespace. */
export function findUnknownKeys(usage: Pick<Usage, 'reads'>, messages: Map<string, unknown>, namespaces: Set<string>) {
  const unknown: (ReadInFile & { candidates: string[] })[] = [];
  for (const read of usage.reads) {
    if (read.method === 'has') continue;
    const candidates = read.namespaces.map((ns) => join(ns, read.key));
    const found = candidates.some((key) => messages.has(key) || (read.method === 'raw' && namespaces.has(key)));
    if (!found) unknown.push({ ...read, candidates });
  }
  return unknown;
}

/** Catalog keys nothing reads, with the ones a computed key may read set aside. */
export function findUnusedKeys(keys: Iterable<string>, usage: Pick<Usage, 'used' | 'dynamicPrefixes'>) {
  const unused: string[] = [];
  const dynamic: string[] = [];
  for (const key of [...keys].sort()) {
    if (usage.used.has(key)) continue;
    if ([...usage.dynamicPrefixes].some((prefix) => key.startsWith(prefix))) dynamic.push(key);
    else unused.push(key);
  }
  return { unused, dynamic };
}
