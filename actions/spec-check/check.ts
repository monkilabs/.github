// Checks each unit's SPEC.md against its acceptance tests; what it checks and
// why is in action.yml's header. Configured through the environment variables
// that action sets (see readConfig), so it also runs locally:
//
//   node check.ts
//   SPEC_PATH=packages MODE=report node check.ts
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MODES = ['error', 'report'];
const RISKS = ['critical', 'standard', 'low'];
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', 'target']);

/** `PWR-2`, and `PWR-A1` for a line under "Always true". */
const ID = /[A-Z][A-Z0-9]*-A?\d+/;
const ID_AT_START = new RegExp(`^(${ID.source})(?![\\w-])\\s*(.*)$`);
/** Every line here is a requirement, so one without an ID is a slip. Elsewhere only a line that starts with an ID is one. */
const REQUIREMENT_SECTIONS = new Set(['requirements', 'always true']);
/** How a spec's template writes the word when it explains it. */
const OPEN_EXPLAINED = '`OPEN: …`';

/** Test files by the names the common runners look for; anything else in acceptance/ is a helper. */
export const TEST_FILE = /(?:\.(?:test|spec)\.[^.]+|_(?:test|spec)\.[^.]+|Tests?\.[^.]+)$|^test_.+\.[^.]+$/;
export const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#|--|<!--)/;
export const SKIPPED_TEST = /\.(?:skip|todo|fixme)\b|\b(?:xit|xtest|xdescribe)\s*\(|@(?:Disabled|Ignore)\b|\bmark\.(?:skip|xfail)\b/;

/** What stands above a spec's text. A list holds words, never another list. */
type Front = Record<string, string | string[]>;

interface Note {
  line: number;
  text: string;
}

export interface Spec {
  front: Front | null;
  requirements: { id: string; line: number }[];
  /** Items under a heading for requirements that start with no ID. */
  unnumbered: Note[];
  open: Note[];
}

/** Something to report. Without a file it is about the run. */
export interface Problem {
  file?: string;
  line?: number;
  title: string;
  text: string;
}

const words = (value: string | undefined) => (value ?? '').split(/[\s,]+/).filter(Boolean);

class ConfigError extends Error {}

/** The check's settings, from the environment the action sets. */
export function readConfig(env: NodeJS.ProcessEnv) {
  const config = {
    path: (env.SPEC_PATH ?? '').trim() || '.',
    ignore: words(env.IGNORE).map((dir) => path.normalize(dir).replace(/[/\\]+$/, '')),
    mode: (env.MODE ?? '').trim() || 'error',
  };
  if (!MODES.includes(config.mode)) {
    throw new ConfigError(`mode must be one of ${MODES.join(', ')}, got "${config.mode}".`);
  }
  return config;
}

/** Every SPEC.md under `root`, in a fixed order. A link is not followed. */
export function findSpecs(root: string, { cwd, ignore = [] }: { cwd: string; ignore?: string[] }): string[] {
  const ignored = new Set(ignore.map((dir) => path.resolve(cwd, dir)));
  const found: string[] = [];
  const visit = (dir: string) => {
    if (ignored.has(dir)) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !SKIPPED_DIRS.has(entry.name)) visit(full);
      } else if (entry.isFile() && entry.name === 'SPEC.md') {
        found.push(full);
      }
    }
  };
  visit(root);
  return found;
}

/** A front matter value: a plain or quoted word, or a list in brackets. */
function scalar(raw: string): string | string[] {
  const text = raw.replace(/\s+#.*$/, '').trim();
  if (text.startsWith('[') && text.endsWith(']')) {
    return text.slice(1, -1).split(',').map((item) => scalar(item) as string).filter((item) => item !== '');
  }
  return text.replace(/^(['"])(.*)\1$/, '$2');
}

/**
 * The spec's front matter, requirements and open questions, each with its
 * line. Front matter is the small part of YAML a spec needs: `key: value`,
 * `key: [a, b]`, and a list with one `- item` a line.
 */
export function parseSpec(text: string): Spec {
  const lines = text.split(/\r?\n/);
  const spec: Spec = { front: null, requirements: [], unnumbered: [], open: [] };
  let start = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
    if (end > 0) {
      spec.front = {};
      let list: string | null = null;
      for (const line of lines.slice(1, end)) {
        const item = /^\s*-\s+(.+)$/.exec(line);
        const pair = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
        if (pair) {
          const value = scalar(pair[2]);
          spec.front[pair[1]] = value;
          list = value === '' ? pair[1] : null;
        } else if (item && list) {
          if (!Array.isArray(spec.front[list])) spec.front[list] = [];
          (spec.front[list] as string[]).push(scalar(item[1]) as string);
        }
      }
      start = end + 1;
    }
  }

  let section = '';
  let fence: string | null = null;
  let comment = false;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i];
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = null;
      continue;
    }
    if (comment) {
      if (line.includes('-->')) comment = false;
      continue;
    }
    if (mark) {
      fence = mark;
      continue;
    }
    if (/^\s*<!--/.test(line)) {
      comment = !line.includes('-->');
      continue;
    }
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      section = heading[1].toLowerCase();
      continue;
    }
    const item = /^[-*+]\s+(.*)$/.exec(line);
    const body = (item ? item[1] : line).trim().replace(/^[*_`]+/, '');
    const open = /\bOPEN:.*/.exec(line.replaceAll(OPEN_EXPLAINED, ''));
    if (open) spec.open.push({ line: i + 1, text: open[0] });
    const match = item && ID_AT_START.exec(body);
    if (match) spec.requirements.push({ id: match[1], line: i + 1 });
    else if (item && !open && REQUIREMENT_SECTIONS.has(section)) spec.unnumbered.push({ line: i + 1, text: item[1].trim() });
  }
  return spec;
}

/** Every file under a directory, in a fixed order. */
function filesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : filesIn(full);
      return entry.isFile() ? [full] : [];
    });
}

/** The requirement IDs with these prefixes that a test file names, with the first line of each. */
export function idsNamed(text: string, prefixes: Set<string>): Map<string, number> {
  const named = new Map<string, number>();
  if (prefixes.size === 0) return named;
  const pattern = new RegExp(`(?<![\\w-])(?:${[...prefixes].join('|')})-A?\\d+(?![\\w-])`, 'g');
  text.split(/\r?\n/).forEach((line, i) => {
    if (COMMENT_LINE.test(line) || SKIPPED_TEST.test(line)) return;
    for (const [id] of line.matchAll(pattern)) if (!named.has(id)) named.set(id, i + 1);
  });
  return named;
}

const prefixOf = (id: string) => id.slice(0, id.lastIndexOf('-'));

/** Checks the specs under `root`; returns the units and every problem found. */
export function checkSpecs(root: string, { cwd = root, ignore = [] }: { cwd?: string; ignore?: string[] } = {}) {
  const problems: Problem[] = [];
  const add = (file: string, line: number, title: string, text: string) => problems.push({ file, line, title, text });
  const units = findSpecs(root, { cwd, ignore }).map((file) => ({ file, dir: path.dirname(file), ...parseSpec(readFileSync(file, 'utf8')) }));
  const at = (file: string, line: number) => `${path.relative(cwd, file)}:${line}`;

  const byId = new Map<string, (typeof units)[number]>();
  for (const unit of units) {
    const { file, front } = unit;
    if (!front) {
      add(file, 1, 'Spec front matter', 'The spec has no front matter: start it with id, risk, owner and depends_on between two --- lines.');
      continue;
    }
    if (typeof front.id !== 'string' || front.id === '') {
      add(file, 1, 'Spec front matter', 'The spec has no id: tests, traces and unit.json refer to the unit by it.');
    } else if (byId.has(front.id)) {
      add(file, 1, 'Repeated unit id', `The id "${front.id}" is already ${path.relative(cwd, byId.get(front.id)!.file)}'s.`);
    } else {
      byId.set(front.id, unit);
    }
    if (!RISKS.includes(front.risk as string)) {
      add(file, 1, 'Spec front matter', `risk must be one of ${RISKS.join(', ')}, got "${front.risk ?? ''}".`);
    }
    if (typeof front.owner !== 'string' || front.owner === '') {
      add(file, 1, 'Spec front matter', 'The spec has no owner: name the person or team who answers for the unit.');
    }
  }

  const seen = new Map<string, string>();
  for (const unit of units) {
    const { file, dir, front, requirements } = unit;
    for (const id of [front?.depends_on ?? []].flat().filter(Boolean)) {
      if (!byId.has(id)) add(file, 1, 'Unknown dependency', `depends_on names "${id}", and no SPEC.md has that id.`);
    }
    for (const { line, text } of unit.open) add(file, line, 'Open question', `Answer this before the change merges: ${text}`);
    for (const { line, text } of unit.unnumbered) {
      add(file, line, 'Requirement without an ID', `Start it with an ID, such as "- ABC-1  When …", so a test can name it: ${text}`);
    }
    for (const { id, line } of requirements) {
      if (seen.has(id)) add(file, line, 'Repeated requirement ID', `${id} is already at ${seen.get(id)}. Give this one the next free number.`);
      else seen.set(id, at(file, line));
    }
    // Its requirements stand in a spec that several apps share, and are checked there.
    const shared = typeof front?.shared === 'string' && front.shared !== '';
    if (requirements.length === 0 && unit.unnumbered.length === 0 && !shared && ['critical', 'standard'].includes(front?.risk as string)) {
      add(file, 1, 'No requirements', `A ${front?.risk} unit needs at least one requirement with an ID.`);
    }

    const ids = new Set(requirements.map((r) => r.id));
    const prefixes = new Set([...ids].map(prefixOf));
    const tested = new Set<string>();
    for (const test of filesIn(path.join(dir, 'acceptance')).filter((f) => TEST_FILE.test(path.basename(f)))) {
      const named = idsNamed(readFileSync(test, 'utf8'), prefixes);
      if (named.size === 0 && !shared) {
        add(test, 1, 'Test without a requirement', `This acceptance test names no requirement of ${path.relative(cwd, file)}. Put the ID it proves in its title.`);
      }
      for (const [id, line] of named) {
        if (ids.has(id)) tested.add(id);
        else add(test, line, 'Unknown requirement', `${id} is not in ${path.relative(cwd, file)}. Add the requirement, or correct the ID.`);
      }
    }
    for (const { id, line } of requirements) {
      if (!tested.has(id)) add(file, line, 'Requirement without a test', `No test in ${path.relative(cwd, path.join(dir, 'acceptance'))}/ names ${id}.`);
    }

    const record = path.join(dir, 'unit.json');
    if (existsSync(record)) {
      try {
        const { id } = JSON.parse(readFileSync(record, 'utf8'));
        if (id !== front?.id) add(record, 1, 'Record of another unit', `unit.json has the id "${id}", and the spec beside it has "${front?.id ?? ''}".`);
      } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
        add(record, 1, 'Unreadable record', `unit.json is not a JSON object: ${error.message}`);
      }
    }
  }
  return { units, requirements: seen.size, problems };
}

// GitHub reads %, CR and LF in a workflow command, and : and , in its properties.
const escapeData = (text: string) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (text: string) => escapeData(text).replace(/:/g, '%3A').replace(/,/g, '%2C');

export function formatProblem(problem: Problem, { actions, cwd, level }: { actions: boolean; cwd: string; level: 'error' | 'warning' | 'notice' }): string {
  const file = problem.file ? path.relative(cwd, problem.file) : '';
  if (actions) {
    const where = file ? `file=${escapeProperty(file)},line=${problem.line},` : '';
    return `::${level} ${where}title=${escapeProperty(problem.title)}::${escapeData(problem.text)}`;
  }
  return `${file ? `${file}:${problem.line}: ` : ''}${level}: ${problem.text}`;
}

/** Runs the check as the action does; returns the exit code. */
export function main(env = process.env, { cwd = process.cwd(), log = console.log }: { cwd?: string; log?: (line: string) => void } = {}): number {
  const actions = env.GITHUB_ACTIONS === 'true';
  let config;
  try {
    config = readConfig(env);
    if (!existsSync(path.resolve(cwd, config.path))) throw new ConfigError(`path "${config.path}" does not exist.`);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    log(formatProblem({ title: 'Spec check', text: error.message }, { actions, cwd, level: 'error' }));
    return 1;
  }
  const { units, requirements, problems } = checkSpecs(path.resolve(cwd, config.path), { cwd, ignore: config.ignore });
  const level = config.mode === 'report' ? 'warning' : 'error';
  for (const problem of problems) log(formatProblem(problem, { actions, cwd, level }));
  const summary = `${units.length} unit(s), ${requirements} requirement(s), ${problems.length} problem(s).`;
  log(summary);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Specs and their tests\n\n${summary}\n`);
  return problems.length > 0 && config.mode === 'error' ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
