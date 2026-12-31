// Checks next-intl JSON message catalogs against their source locale; what it
// checks and why is in action.yml's header. Configured through the
// environment variables that action sets (see readConfig), so it also runs
// locally:
//
//   MESSAGES_DIR=messages node check.ts
//
// Plural branches are not compared with the source's, because the forms a
// count takes belong to each language: English has one and other, Polish adds
// few and many. With plural-categories set, each plural is checked against
// its own language's CLDR rules instead (Intl.PluralRules, built into Node).
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CatalogError, loadCatalogs, type Catalog, type Message } from './catalog.ts';
import { IcuSyntaxError, parseMessage, signature, type ArgumentType, type Plural, type Signature } from './icu.ts';
import { collectUsage, findUnknownKeys, findUnusedKeys } from './usage.ts';

type Level = 'error' | 'warning' | 'notice';

/** Where a problem is; empty when it is about the run. */
interface Where {
  file?: string;
  line?: number;
}

interface Problem extends Where {
  level: Level;
  title: string;
  text: string;
}

type Config = ReturnType<typeof readConfig>;

const MODES = ['off', 'warn', 'error'];
const PLURAL_MODES = ['off', 'known', 'complete'];

/** A key pattern: `*` matches within one segment, `**` across segments. */
export function keyMatcher(patterns: string[]): (key: string) => boolean {
  if (patterns.length === 0) return () => false;
  const source = patterns
    .map((p) => p.split('**').map((part) => part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^.]*')).join('.*'))
    .join('|');
  const re = new RegExp(`^(?:${source})$`);
  return (key) => re.test(key);
}

const words = (value: string | undefined) => (value ?? '').split(/[\s,]+/).filter(Boolean);

class ConfigError extends Error {}

/** The check's settings, from the environment the action sets. */
export function readConfig(env: NodeJS.ProcessEnv) {
  const config = {
    messagesDir: (env.MESSAGES_DIR ?? '').trim(),
    sourceLocale: (env.SOURCE_LOCALE ?? '').trim() || 'en',
    allowMissing: new Set(words(env.ALLOW_MISSING)),
    ignoreKeys: words(env.IGNORE_KEYS),
    pluralCategories: (env.PLURAL_CATEGORIES ?? '').trim() || 'off',
    localeTags: new Map<string, string>(),
    sourceDirs: words(env.SOURCE_DIRS),
    unknownKeys: (env.UNKNOWN_KEYS ?? '').trim() || 'off',
    unusedKeys: (env.UNUSED_KEYS ?? '').trim() || 'off',
    dynamicKeys: words(env.DYNAMIC_KEYS),
  };
  if (!config.messagesDir) throw new ConfigError('messages-dir is empty: name the directory that holds the catalogs.');
  if (!PLURAL_MODES.includes(config.pluralCategories)) {
    throw new ConfigError(`plural-categories must be one of ${PLURAL_MODES.join(', ')}, got "${config.pluralCategories}".`);
  }
  for (const [name, value] of [['unknown-keys', config.unknownKeys], ['unused-keys', config.unusedKeys]]) {
    if (!MODES.includes(value)) throw new ConfigError(`${name} must be one of ${MODES.join(', ')}, got "${value}".`);
  }
  if ((config.unknownKeys !== 'off' || config.unusedKeys !== 'off') && config.sourceDirs.length === 0) {
    throw new ConfigError('unknown-keys and unused-keys scan the code in source-dirs, which is empty.');
  }
  for (const entry of words(env.LOCALE_TAGS)) {
    const match = /^([^=]+)=([^=]+)$/.exec(entry);
    if (!match) throw new ConfigError(`locale-tags entry "${entry}" is not locale=tag.`);
    config.localeTags.set(match[1], match[2]);
  }
  return config;
}

type Kind = 'value' | 'select' | 'date';

// The kinds of argument a translation may swap for one another. A plain
// {count} and a plural on it are the same to the code that passes the value:
// a language with plural forms where the source has none (or none where the
// source has some) writes one where the source wrote the other.
const KIND: Record<ArgumentType, Kind> = {
  argument: 'value',
  number: 'value',
  plural: 'value',
  selectordinal: 'value',
  select: 'select',
  date: 'date',
  time: 'date',
};
const KIND_NAME: Record<Kind, string> = { value: 'value or count', select: 'select', date: 'date or time' };
const kinds = (types: Set<ArgumentType>) => [...new Set([...types].map((t) => KIND[t]))].sort();
const list = (items: string[]) => [...items].sort().join(', ');

/** How a translation's signature differs from the source's: [level, text] pairs. */
export function compareSignatures(source: Signature, target: Signature, sourceLocale: string): [level: 'error' | 'warning', text: string][] {
  const out: [level: 'error' | 'warning', text: string][] = [];
  for (const tag of target.tags) {
    if (!source.tags.has(tag)) out.push(['error', `uses the tag <${tag}>, which the ${sourceLocale} message does not, so the code passes nothing for it`]);
  }
  for (const tag of source.tags) {
    if (!target.tags.has(tag)) out.push(['error', `drops the tag <${tag}> that the ${sourceLocale} message has`]);
  }
  for (const name of target.args.keys()) {
    if (!source.args.has(name)) out.push(['error', `uses {${name}}, which the ${sourceLocale} message does not, so the code may not pass it`]);
  }
  for (const [name, types] of source.args) {
    if (target.args.has(name)) continue;
    if ([...types].every((t) => t === 'select')) {
      out.push(['warning', `leaves out the choice {${name}, select} that the ${sourceLocale} message makes`]);
    } else {
      out.push(['error', `drops {${name}}, which the ${sourceLocale} message has`]);
    }
  }
  for (const [name, types] of source.args) {
    const targetTypes = target.args.get(name);
    if (!targetTypes) continue;
    const a = kinds(types);
    const b = kinds(targetTypes);
    if (a.join() !== b.join()) {
      out.push(['error', `uses {${name}} as a ${b.map((k) => KIND_NAME[k]).join(' and ')}, where the ${sourceLocale} message has a ${a.map((k) => KIND_NAME[k]).join(' and ')}`]);
    }
  }
  for (const [name, branches] of source.selects) {
    const targetBranches = target.selects.get(name);
    if (!targetBranches) continue;
    const missing = [...branches].filter((b) => !targetBranches.has(b));
    const extra = [...targetBranches].filter((b) => !branches.has(b));
    if (missing.length > 0) out.push(['error', `{${name}, select} has no branch ${list(missing)}, which the ${sourceLocale} message has`]);
    if (extra.length > 0) out.push(['error', `{${name}, select} has the branch ${list(extra)}, which the ${sourceLocale} message does not`]);
  }
  return out;
}

const CATEGORY_ORDER = ['zero', 'one', 'two', 'few', 'many', 'other'];
// CLDR's integer rules for every language repeat within a hundred below a
// million, so 0-999 selects every category a count of whole things can.
const WHOLE_NUMBERS = Array.from({ length: 1000 }, (_, n) => n);
const pluralCache = new Map<string, { known: string[]; counted: string[] }>();

function pluralInfo(tag: string, type: Intl.PluralRuleType) {
  const id = `${tag}|${type}`;
  if (!pluralCache.has(id)) {
    const rules = new Intl.PluralRules(tag, { type });
    const counted = new Set<string>(WHOLE_NUMBERS.map((n) => rules.select(n)));
    pluralCache.set(id, {
      known: rules.resolvedOptions().pluralCategories,
      counted: CATEGORY_ORDER.filter((c) => counted.has(c)),
    });
  }
  return pluralCache.get(id)!;
}

/** Whether Intl has plural rules for the tag; false for a well-formed tag it has no data for, such as `cz`. */
export function hasPluralRules(tag: string): boolean {
  try {
    return Intl.PluralRules.supportedLocalesOf([tag]).length > 0;
  } catch {
    return false;
  }
}

/**
 * Each plural's branches against the language's CLDR categories: a branch for
 * a category the language never selects (`few` in German) never renders, and
 * with `complete`, each category a whole number selects needs its branch
 * (Czech `few` for 2-4). An exact branch (`=0`) is one number, not a category.
 */
export function pluralProblems(tag: string, plurals: Plural[], mode: string): string[] {
  const out: string[] = [];
  for (const plural of plurals) {
    const type = plural.type === 'selectordinal' ? 'ordinal' : 'cardinal';
    const { known, counted } = pluralInfo(tag, type);
    const categories = plural.branches.filter((b) => !b.startsWith('='));
    for (const branch of categories) {
      if (!known.includes(branch)) out.push(`{${plural.name}, ${plural.type}} has the branch ${branch}, which ${tag} never selects`);
    }
    if (mode !== 'complete') continue;
    const missing = counted.filter((c) => !categories.includes(c));
    if (missing.length > 0) out.push(`{${plural.name}, ${plural.type}} has no branch ${missing.join(', ')}, which ${tag} selects for whole numbers`);
  }
  // Two plurals on one argument (one in each branch of a select) say it once.
  return [...new Set(out)];
}

/** Every problem in the catalogs under config.messagesDir, and what was read. */
export function checkCatalogs(config: Config) {
  const problems: Problem[] = [];
  const add = (level: Level, title: string, where: Where, text: string) => problems.push({ level, title, ...where, text });
  const ignored = keyMatcher(config.ignoreKeys);
  const { layout, locales } = loadCatalogs(config.messagesDir, config.sourceLocale);
  const src = config.sourceLocale;
  const source = locales.get(src)!;

  for (const locale of config.allowMissing) {
    if (locale !== '*' && !locales.has(locale)) add('warning', 'Unknown locale', {}, `allow-missing names ${locale}, which has no catalog in ${config.messagesDir}.`);
  }

  const parsed = new Map<string, Signature | IcuSyntaxError>();
  const parseOnce = (locale: string, key: string, message: Message) => {
    const id = `${locale}\u0000${key}`;
    if (!parsed.has(id)) {
      try {
        parsed.set(id, signature(parseMessage(message.value as string)));
      } catch (error) {
        // The parser recurses per nesting level, so a message nested deeply
        // enough runs out of stack: no real catalog does, but it is still a
        // message next-intl cannot use, so it is reported like one.
        if (error instanceof RangeError) {
          parsed.set(id, new IcuSyntaxError('the message nests too deeply to parse', 0));
        } else if (error instanceof IcuSyntaxError) {
          parsed.set(id, error);
        } else {
          throw error;
        }
      }
    }
    return parsed.get(id)!;
  };

  const tags = new Map<string, string>();
  if (config.pluralCategories !== 'off') {
    for (const locale of locales.keys()) {
      const tag = config.localeTags.get(locale) ?? locale;
      if (hasPluralRules(tag)) {
        tags.set(locale, tag);
      } else {
        add('error', 'No plural rules', {}, `${locale}: Intl has no plural rules for "${tag}", so its plurals cannot be checked. Map the locale to its language in locale-tags, such as ${locale}=<language>.`);
      }
    }
  }

  const allowsMissing = (locale: string) => config.allowMissing.has('*') || config.allowMissing.has(locale);
  const allowed = new Map<string, number>();

  for (const [locale, catalog] of locales) {
    for (const dup of catalog.duplicates) {
      add('error', 'Duplicate key', { file: dup.file, line: dup.line }, `${locale}: ${dup.key} is written twice; JSON keeps the last copy and drops this one.`);
    }
    for (const dot of catalog.dotted) {
      add('error', 'Dot in a key', { file: dot.file, line: dot.line }, `${locale}: ${dot.key} has a dot in a key name, which next-intl reads as nesting, so no t() call can reach it.`);
    }

    if (locale !== src) {
      for (const [key, message] of source.messages) {
        if (ignored(key) || catalog.messages.has(key)) continue;
        if (allowsMissing(locale)) {
          allowed.set(locale, (allowed.get(locale) ?? 0) + 1);
          continue;
        }
        add('error', 'Missing translation', { file: message.file, line: message.line }, `${locale}: ${key} is in ${src} but missing from ${locale}.`);
      }
      for (const [key, message] of catalog.messages) {
        if (ignored(key) || source.messages.has(key)) continue;
        add('error', 'Extra key', { file: message.file, line: message.line }, `${locale}: ${key} is not in ${src}, so no code reads it, or it is misspelt.`);
      }
    }

    for (const [key, message] of catalog.messages) {
      if (ignored(key)) continue;
      const where = { file: message.file, line: message.line };
      const { value } = message;
      if (Array.isArray(value)) continue;
      if (value === null || (typeof value === 'string' && value.trim() === '')) {
        add('error', 'Empty message', where, `${locale}: ${key} is empty.`);
        continue;
      }
      if (typeof value !== 'string') {
        add('error', 'Not a message', where, `${locale}: ${key} is a ${typeof value}, not a string.`);
        continue;
      }
      const sig = parseOnce(locale, key, message);
      if (sig instanceof IcuSyntaxError) {
        add('error', 'Invalid ICU message', where, `${locale}: ${key} cannot be parsed: ${sig.message} (at character ${sig.offset + 1}).`);
        continue;
      }
      if (tags.has(locale)) {
        for (const text of pluralProblems(tags.get(locale)!, sig.plurals, config.pluralCategories)) {
          add('error', 'Plural forms', where, `${locale}: ${key}: ${text}.`);
        }
      }
      if (locale === src) continue;
      const sourceMessage = source.messages.get(key);
      if (!sourceMessage || typeof sourceMessage.value !== 'string' || sourceMessage.value.trim() === '') continue;
      const sourceSig = parseOnce(src, key, sourceMessage);
      if (sourceSig instanceof IcuSyntaxError) continue;
      for (const [level, text] of compareSignatures(sourceSig, sig, src)) {
        add(level, level === 'error' ? 'ICU arguments differ' : 'Choice left out', where, `${locale}: ${key} ${text}.`);
      }
    }
  }

  for (const [locale, count] of allowed) {
    add('notice', 'Missing translations allowed', {}, `${locale}: ${count} key(s) of ${src} are missing, which allow-missing permits.`);
  }

  return { layout, locales, source, problems };
}

/** Problems the code scan finds: keys the code reads that the source lacks, and keys nothing reads. */
export function checkUsage(config: Config, source: Catalog): Problem[] {
  const problems: Problem[] = [];
  const usage = collectUsage(config.sourceDirs);
  const ignored = keyMatcher(config.ignoreKeys);
  if (config.unknownKeys !== 'off') {
    for (const read of findUnknownKeys(usage, source.messages, source.namespaces)) {
      const call = read.method ? `.${read.method}` : '';
      problems.push({
        level: config.unknownKeys === 'warn' ? 'warning' : 'error',
        title: 'Unknown key',
        file: read.file,
        line: read.line,
        text: `reads ${read.candidates.join(' or ')} (${read.name}${call}('${read.key}')), which ${config.sourceLocale} does not have.`,
      });
    }
  }
  if (config.unusedKeys !== 'off') {
    const dynamic = keyMatcher(config.dynamicKeys);
    const keys = [...source.messages.keys()].filter((key) => !ignored(key) && !dynamic(key));
    const { unused } = findUnusedKeys(keys, usage);
    for (const key of unused) {
      const message = source.messages.get(key)!;
      problems.push({
        level: config.unusedKeys === 'warn' ? 'warning' : 'error',
        title: 'Unused key',
        file: message.file,
        line: message.line,
        text: `${key} is read by no code under ${config.sourceDirs.join(', ')}.`,
      });
    }
  }
  return problems;
}

// A workflow command's data and properties, escaped as the runner expects.
const escapeData = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (s: string) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** One problem as the line that reports it: a workflow command in Actions, plain text elsewhere. */
export function formatProblem(problem: Problem, { actions, cwd }: { actions: boolean; cwd: string }): string {
  const file = problem.file ? path.relative(cwd, problem.file) : '';
  if (actions) {
    const props: string[] = [];
    if (file) props.push(`file=${escapeProperty(file)}`);
    if (file && problem.line) props.push(`line=${problem.line}`);
    props.push(`title=${escapeProperty(problem.title)}`);
    return `::${problem.level} ${props.join(',')}::${escapeData(problem.text)}`;
  }
  const at = file ? `${file}${problem.line ? `:${problem.line}` : ''}: ` : '';
  return `${at}${problem.level}: ${problem.text}`;
}

function summarize(config: Config, result: ReturnType<typeof checkCatalogs> | undefined, problems: Problem[]): string {
  const errors = problems.filter((p) => p.level === 'error').length;
  const warnings = problems.filter((p) => p.level === 'warning').length;
  const keyCount = result ? result.source.messages.size : 0;
  const layout = result ? (result.layout === 'file' ? 'one file per locale' : 'a folder per locale') : '';
  const lines = [`### Translation catalogs: ${config.messagesDir}`, ''];
  if (result) {
    lines.push(`${result.locales.size} locale(s) in ${layout}, source ${config.sourceLocale} with ${keyCount} key(s).`, '');
  }
  lines.push(`${errors} error(s), ${warnings} warning(s).`);
  const byTitle = new Map<string, number>();
  for (const p of problems) byTitle.set(p.title, (byTitle.get(p.title) ?? 0) + 1);
  if (byTitle.size > 0) {
    lines.push('', '| Problem | Count |', '| --- | --- |');
    for (const [title, count] of [...byTitle].sort()) lines.push(`| ${title} | ${count} |`);
  }
  return `${lines.join('\n')}\n`;
}

/** Runs the check as the action does; returns the exit code. */
export function main(env = process.env, { cwd = process.cwd(), log = console.log }: { cwd?: string; log?: (line: string) => void } = {}): number {
  const actions = env.GITHUB_ACTIONS === 'true';
  let config: Config | undefined;
  let result: ReturnType<typeof checkCatalogs> | undefined;
  const problems: Problem[] = [];
  try {
    config = readConfig(env);
    config.messagesDir = path.resolve(cwd, config.messagesDir);
    config.sourceDirs = config.sourceDirs.map((dir) => path.resolve(cwd, dir));
    result = checkCatalogs(config);
    problems.push(...result.problems);
    if (config.unknownKeys !== 'off' || config.unusedKeys !== 'off') problems.push(...checkUsage(config, result.source));
  } catch (error) {
    if (!(error instanceof ConfigError || error instanceof CatalogError)) throw error;
    problems.push({ level: 'error', title: 'Translation check', text: error.message });
  }
  const display = config ? path.relative(cwd, config.messagesDir) || '.' : '';
  if (result) {
    const layout = result.layout === 'file' ? 'one file per locale' : 'a folder per locale';
    // Locale names are file names, and a file name can hold a line break that
    // would start a workflow command of its own.
    const locales = escapeData([...result.locales.keys()].join(', '));
    log(`Checking ${escapeData(display)}: ${result.locales.size} locale(s) (${locales}) in ${layout}, source ${escapeData(config!.sourceLocale)} with ${result.source.messages.size} key(s).`);
  }
  for (const problem of problems) log(formatProblem(problem, { actions, cwd }));
  const errors = problems.filter((p) => p.level === 'error').length;
  const warnings = problems.filter((p) => p.level === 'warning').length;
  log(errors === 0 ? `No errors${warnings ? `, ${warnings} warning(s)` : ''}.` : `${errors} error(s), ${warnings} warning(s).`);
  if (env.GITHUB_STEP_SUMMARY && config) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, summarize({ ...config, messagesDir: display }, result, problems));
  }
  return errors === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
