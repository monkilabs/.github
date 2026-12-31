// Reads one top-level key of a repository's manifest.yaml, for the actions
// that need a project's own choices from it: its exceptions, its mutation
// floors.
//
// Node has no YAML parser and the actions install nothing, so this reads the
// part of YAML such a file is written in: nested keys, lists, [a, b] and
// { a: b }, quoted and plain text over one line or several, | and > blocks,
// and comments. Anything else (an anchor, an alias, a tag, a tab for
// indentation) is refused with its line, never guessed at: an exception that
// was misread would switch a check off, or fail one, without a word.
//
// Only the asked-for key is read, so an unusual construct elsewhere in the file
// is nobody's problem.

export class ManifestError extends Error {}

export type ManifestValue = null | boolean | number | string | ManifestValue[] | ManifestMap;
export type ManifestMap = { [key: string]: ManifestValue };

/** A line of the file: its number and its text. */
interface RawLine {
  n: number;
  raw: string;
}

/** The same without its comment, and how far in it starts. */
interface Line extends RawLine {
  indent: number;
  text: string;
}

const fail: (line: number, why: string) => never = (line, why) => {
  throw new ManifestError(`line ${line}: ${why}`);
};

const isListItem = (text: string) => /^-(?:\s|$)/.test(text);
const KEY = /^(?:"([^"]*)"|'([^']*)'|([A-Za-z_][^:#"'[\]{},]*?))\s*:(?:\s+(.*))?$/;

/** The line without its comment: a # at the start or after a space, outside quotes. */
function withoutComment(line: string): string {
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    const before = line[i - 1] ?? ' ';
    if (quote) {
      if (c === '\\' && quote === '"') i += 1;
      else if (c === quote) quote = '';
    } else if ((c === '"' || c === "'") && /[\s[{,:]/.test(before)) {
      quote = c;
    } else if (c === '#' && /\s/.test(before)) {
      return line.slice(0, i);
    }
  }
  return line;
}

/** A plain word: null, a boolean, a number, or text as written. A date stays text. */
function plain(text: string): ManifestValue {
  if (text === '' || text === '~' || text === 'null') return null;
  if (text === 'true') return true;
  if (text === 'false') return false;
  return /^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : text;
}

function setKey(map: ManifestMap, key: string, value: ManifestValue, line: number) {
  if (key === '__proto__') fail(line, 'the key __proto__ is reserved.');
  if (Object.hasOwn(map, key)) fail(line, `the key "${key}" is there twice.`);
  map[key] = value;
}

/** One value written in a line: a list or map in brackets, quoted text, or a plain word. */
function parseInline(text: string, line: number): ManifestValue {
  let at = 0;
  const skip = () => {
    while (/\s/.test(text[at] ?? '')) at += 1;
  };
  const quoted = (): string => {
    const quote = text[at];
    let value = '';
    for (at += 1; at < text.length; at += 1) {
      const c = text[at];
      if (c === quote) {
        if (quote === "'" && text[at + 1] === "'") at += 1;
        else {
          at += 1;
          return value;
        }
      } else if (c === '\\' && quote === '"') {
        at += 1;
        const escaped = ({ n: '\n', t: '\t', '"': '"', '\\': '\\', '/': '/' } as Record<string, string | undefined>)[text[at]];
        if (escaped === undefined) fail(line, `cannot read the escape \\${text[at] ?? ''}.`);
        value += escaped;
        continue;
      }
      value += c;
    }
    return fail(line, `the ${quote} is never closed.`);
  };
  const word = (stops: RegExp) => {
    const start = at;
    while (at < text.length && !stops.test(text[at])) at += 1;
    return text.slice(start, at).trim();
  };
  const value = (stops: RegExp): ManifestValue => {
    skip();
    const c = text[at];
    if (c === '"' || c === "'") return quoted();
    if (c === '[') return list();
    if (c === '{') return map();
    if (/[&*!|>%@`]/.test(c ?? '')) fail(line, `cannot read a value that starts with ${c}. Write it in quotes if it is text.`);
    const found = word(stops);
    if (/:(?:\s|$)/.test(found)) fail(line, `"${found}" holds a colon. Write it in quotes if it is text.`);
    return plain(found);
  };
  const items = (close: string, read: () => void) => {
    at += 1;
    for (;;) {
      skip();
      if (text[at] === close) {
        at += 1;
        return;
      }
      if (at >= text.length) fail(line, `the list or map is missing its ${close}.`);
      read();
      skip();
      if (text[at] === ',') at += 1;
      else if (text[at] !== close) fail(line, `expected a comma or ${close}.`);
    }
  };
  const list = () => {
    const out: ManifestValue[] = [];
    items(']', () => out.push(value(/[,\]]/)));
    return out;
  };
  const map = () => {
    const out: ManifestMap = {};
    items('}', () => {
      const key = /["']/.test(text[at]) ? quoted() : word(/[:,}]/);
      skip();
      if (text[at] !== ':') fail(line, `"${key}" has no value.`);
      at += 1;
      setKey(out, key, value(/[,}]/), line);
    });
    return out;
  };

  const result = value(/$^/);
  skip();
  if (at < text.length) fail(line, `cannot read "${text.slice(at)}" after the value.`);
  return result;
}

/** Reads the value that `lines` hold: each `{ n, raw }`, its number in the file and its text. */
function parseBlock(source: RawLine[]): ManifestValue {
  const lines: Line[] = source.map(({ n, raw }) => {
    if (/^ *\t/.test(raw)) fail(n, 'a tab indents this line: YAML wants spaces.');
    const text = withoutComment(raw).trimEnd();
    return { n, raw, indent: text.length - text.trimStart().length, text: text.trimStart() };
  });
  let at = 0;
  const peek = (): Line | undefined => {
    while (at < lines.length && lines[at].text === '') at += 1;
    return lines[at];
  };

  const blockText = (header: string, indent: number) => {
    const body: string[] = [];
    while (at < lines.length && (lines[at].raw.trim() === '' || /^ */.exec(lines[at].raw)![0].length > indent)) {
      body.push(lines[at].raw.trimEnd());
      at += 1;
    }
    const margin = Math.min(...body.filter(Boolean).map((line) => /^ */.exec(line)![0].length));
    return body.map((line) => line.slice(margin)).join(header[0] === '|' ? '\n' : ' ').trim();
  };

  /** What follows `key:` or `- `, on the same line and the deeper ones below it. */
  const after = (rest: string, indent: number, n: number, listMayAlign: boolean): ManifestValue => {
    if (rest === '') {
      const next = peek();
      const nested = next && (next.indent > indent || (listMayAlign && next.indent === indent && isListItem(next.text)));
      return nested ? block() : null;
    }
    if (/^[|>][-+]?$/.test(rest)) return blockText(rest, indent);
    let text = rest;
    while ((peek()?.indent ?? -Infinity) > indent) {
      text += ` ${lines[at].text}`;
      at += 1;
    }
    return parseInline(text, n);
  };

  const list = (indent: number) => {
    const out: ManifestValue[] = [];
    while (peek()?.indent === indent && isListItem(peek()!.text)) {
      const line = lines[at];
      const rest = line.text.slice(1).trimStart();
      if (KEY.test(rest) || isListItem(rest)) {
        // `- key: value` opens a map whose other keys line up under this one,
        // and `- - item` a list.
        line.indent += line.text.length - rest.length;
        line.text = rest;
        out.push(block());
      } else {
        at += 1;
        out.push(after(rest, indent, line.n, false));
      }
    }
    return out;
  };

  const map = (indent: number) => {
    const out: ManifestMap = {};
    while (peek()?.indent === indent && !isListItem(peek()!.text)) {
      const { n, text } = lines[at];
      const match = KEY.exec(text);
      if (!match) fail(n, `expected "key: value", got "${text}".`);
      at += 1;
      setKey(out, match[1] ?? match[2] ?? match[3], after(match[4] ?? '', indent, n, true), n);
    }
    return out;
  };

  function block(): ManifestValue {
    const { indent, text, n } = peek()!;
    if (isListItem(text)) return list(indent);
    if (KEY.test(text)) return map(indent);
    at += 1;
    return after(text, indent - 1, n, false);
  }

  const value = peek() ? block() : null;
  if (peek()) fail(peek()!.n, `"${peek()!.text}" does not line up with what is above it.`);
  return value;
}

/** The value of a top-level key; undefined when the file does not have it. */
export function readManifestKey(text: string, key: string): ManifestValue | undefined {
  const lines = text.split(/\r?\n/).map((raw, i) => ({ n: i + 1, raw: i === 0 ? raw.replace(/^\uFEFF/, '') : raw }));
  const isKey = ({ raw }: RawLine) => {
    const match = /^\S/.test(raw) && !isListItem(raw) ? KEY.exec(withoutComment(raw).trimEnd()) : null;
    return match ? (match[1] ?? match[2] ?? match[3]) === key : false;
  };
  const start = lines.findIndex(isKey);
  if (start < 0) return undefined;
  if (lines.slice(start + 1).some(isKey)) fail(start + 1, `the key "${key}" is there twice.`);
  // Up to the next top-level key. A list may stand under its key unindented.
  const length = lines.slice(start + 1).findIndex(({ raw }) => /^[^\s#]/.test(raw) && !isListItem(raw));
  return (parseBlock(lines.slice(start, length < 0 ? undefined : start + 1 + length)) as ManifestMap)[key];
}
