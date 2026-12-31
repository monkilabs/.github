// An ICU MessageFormat parser for the messages next-intl renders, written to
// the same rules as the parser next-intl uses (@formatjs/icu-messageformat-
// parser), so a message it accepts here is one next-intl accepts at runtime.
//
// No dependency, because the caller's node_modules is not ours to rely on. It
// builds only what the check compares: arguments with their types, plural and
// select branches, and rich-text tags. Literal text is skipped. It checks a
// number or date skeleton (`::currency/EUR`) for shape only, not whether each
// stem means anything, and it treats a self-closing tag (`<br/>`) as text, as
// next-intl does.
//
// The rules that decide whether a character is syntax:
//   - `{` opens an argument; `}` closes the branch or argument it is in.
//   - `#` is the number only inside a plural or selectordinal branch.
//   - `<` opens a tag when a letter follows, closes one when `/` follows.
//   - An apostrophe quotes only before `{`, `}`, `<`, `>` (and `#` inside a
//     plural): `'{name}'` is the text {name}. `''` is one apostrophe. Any other
//     apostrophe is text, so "don't" needs no escaping.

const IDENTIFIER = /[^\p{White_Space}\p{Pattern_Syntax}]*/uy;
const WHITE_SPACE = /\p{Pattern_White_Space}/u;
const DECIMAL = /[+-]?[0-9]+/y;

export type PluralType = 'plural' | 'selectordinal';
/** What an argument is used as; `argument` is a plain {name}. */
export type ArgumentType = 'argument' | 'number' | 'date' | 'time' | 'select' | PluralType;

type Element =
  | { type: 'pound' }
  | { type: 'argument' | 'number' | 'date' | 'time'; name: string }
  | { type: 'select' | PluralType; name: string; offset: number; options: Map<string, Element[]> }
  | { type: 'tag'; name: string; children: Element[] };

export interface Plural {
  name: string;
  type: PluralType;
  /** The keys of its branches. */
  branches: string[];
}

export interface Signature {
  args: Map<string, Set<ArgumentType>>;
  tags: Set<string>;
  selects: Map<string, Set<string>>;
  plurals: Plural[];
}

/** A message next-intl would refuse to render, with the offset it failed at. */
export class IcuSyntaxError extends Error {
  offset: number;

  constructor(message: string, offset: number) {
    super(message);
    this.name = 'IcuSyntaxError';
    this.offset = offset;
  }
}

function isAsciiLetter(c: number) {
  return (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a);
}

// A tag name continues with the characters of a custom element name, plus
// upper case letters (React components).
function isTagNameChar(c: number) {
  return (
    c === 0x2d || c === 0x2e || (c >= 0x30 && c <= 0x39) || c === 0x5f || isAsciiLetter(c) ||
    c === 0xb7 || (c >= 0xc0 && c <= 0xd6) || (c >= 0xd8 && c <= 0xf6) || (c >= 0xf8 && c <= 0x37d) ||
    (c >= 0x37f && c <= 0x1fff) || (c >= 0x200c && c <= 0x200d) || (c >= 0x203f && c <= 0x2040) ||
    (c >= 0x2070 && c <= 0x218f) || (c >= 0x2c00 && c <= 0x2fef) || (c >= 0x3001 && c <= 0xd7ff) ||
    (c >= 0xf900 && c <= 0xfdcf) || (c >= 0xfdf0 && c <= 0xfffd) || (c >= 0x10000 && c <= 0xeffff)
  );
}

const isPluralType = (t: string) => t === 'plural' || t === 'selectordinal';

// The skeleton's shape only: something after `::`, and in a number skeleton
// no empty option (`currency/`), which next-intl's parser rejects, and no
// empty stem (`::/currency/EUR`), which its parser accepts but which throws
// when the message is formatted. Whether each stem means anything is not
// checked.
function checkSkeleton(skeleton: string, name: string, type: string, at: number) {
  if (!skeleton) throw new IcuSyntaxError(`{${name}, ${type}} has an empty skeleton after ::`, at);
  if (type !== 'number') return;
  for (const token of skeleton.split(WHITE_SPACE)) {
    if (token === '') continue;
    const [stem, ...options] = token.split('/');
    if (stem === '') {
      throw new IcuSyntaxError(`{${name}, number} has an empty stem in its skeleton`, at);
    }
    if (options.some((option) => option === '')) {
      throw new IcuSyntaxError(`{${name}, number} has an empty option in its skeleton`, at);
    }
  }
}

class Parser {
  s: string;
  i: number;

  constructor(message: string) {
    this.s = message;
    this.i = 0;
  }

  eof() {
    return this.i >= this.s.length;
  }

  /** Undefined past the end, which equals no character: whoever does more than compare asks eof() first. */
  code(at = this.i): number {
    return this.s.codePointAt(at)!;
  }

  peekCode(): number | undefined {
    const c = this.code();
    return this.code(this.i + (c > 0xffff ? 2 : 1));
  }

  bump() {
    if (!this.eof()) this.i += this.code() > 0xffff ? 2 : 1;
  }

  bumpIf(text: string) {
    if (!this.s.startsWith(text, this.i)) return false;
    this.i += text.length;
    return true;
  }

  bumpSpace() {
    while (!this.eof() && WHITE_SPACE.test(String.fromCodePoint(this.code()))) this.bump();
  }

  identifier() {
    IDENTIFIER.lastIndex = this.i;
    const value = IDENTIFIER.exec(this.s)![0];
    this.i += value.length;
    return value;
  }

  fail(message: string, at = this.i): never {
    throw new IcuSyntaxError(message, at);
  }

  /** Elements up to the end, the `}` of the enclosing branch, or a closing tag. */
  message(depth: number, parentType: string, inTag: boolean): Element[] {
    const elements: Element[] = [];
    while (!this.eof()) {
      const c = this.code();
      if (c === 0x7b) {
        elements.push(this.argument(depth, inTag));
      } else if (c === 0x7d && depth > 0) {
        break;
      } else if (c === 0x23 && isPluralType(parentType)) {
        this.bump();
        elements.push({ type: 'pound' });
      } else if (c === 0x3c && this.peekCode() === 0x2f) {
        if (inTag) break;
        this.fail('a closing tag with no opening tag');
      } else if (c === 0x3c && isAsciiLetter(this.peekCode() ?? 0)) {
        const tag = this.tag(depth, parentType);
        if (tag) elements.push(tag);
      } else {
        this.literal(depth, parentType);
      }
    }
    return elements;
  }

  tag(depth: number, parentType: string): Element | null {
    const start = this.i;
    this.bump();
    const name = this.tagName();
    this.bumpSpace();
    if (this.bumpIf('/>')) return null;
    if (!this.bumpIf('>')) this.fail(`<${name}> is not a valid tag`, start);
    const children = this.message(depth + 1, parentType, true);
    if (!this.bumpIf('</')) this.fail(`<${name}> is never closed`, start);
    if (this.eof() || !isAsciiLetter(this.code())) this.fail(`<${name}> has a malformed closing tag`, start);
    const closing = this.tagName();
    if (closing !== name) this.fail(`<${name}> is closed by </${closing}>`, start);
    this.bumpSpace();
    if (!this.bumpIf('>')) this.fail(`<${name}> has a malformed closing tag`, start);
    return { type: 'tag', name, children };
  }

  tagName() {
    const start = this.i;
    this.bump();
    while (!this.eof() && isTagNameChar(this.code())) this.bump();
    return this.s.slice(start, this.i);
  }

  // Text, with quoting resolved. The value is not kept: the check compares
  // structure, not wording.
  literal(depth: number, parentType: string) {
    const start = this.i;
    while (!this.eof()) {
      const c = this.code();
      if (c === 0x27) {
        this.quote(parentType);
        continue;
      }
      if (c === 0x3c) {
        const next = this.peekCode() ?? 0;
        if (isAsciiLetter(next) || next === 0x2f) break;
        this.bump();
        continue;
      }
      if (c === 0x7b || (c === 0x23 && isPluralType(parentType)) || (c === 0x7d && depth > 0)) break;
      this.bump();
    }
    if (this.i === start) this.fail('unexpected character');
  }

  quote(parentType: string) {
    const next = this.peekCode();
    if (next === 0x27) {
      this.i += 2;
      return;
    }
    const quotes = next === 0x7b || next === 0x3c || next === 0x3e || next === 0x7d || (next === 0x23 && isPluralType(parentType));
    this.bump();
    if (!quotes) return;
    // Quoted text runs to the next lone apostrophe, or to the end.
    this.bump();
    while (!this.eof()) {
      if (this.code() === 0x27) {
        if (this.peekCode() === 0x27) {
          this.i += 2;
          continue;
        }
        this.bump();
        return;
      }
      this.bump();
    }
  }

  argument(depth: number, inTag: boolean): Element {
    const open = this.i;
    this.bump();
    this.bumpSpace();
    if (this.eof()) this.fail('an argument is never closed', open);
    if (this.code() === 0x7d) this.fail('an empty argument {}', open);
    const name = this.identifier();
    if (!name) this.fail('an argument has no valid name', open);
    this.bumpSpace();
    if (this.eof()) this.fail(`{${name}} is never closed`, open);
    if (this.bumpIf('}')) return { type: 'argument', name };
    if (!this.bumpIf(',')) this.fail(`{${name}} has an invalid character after its name`, open);
    this.bumpSpace();
    if (this.eof()) this.fail(`{${name}} is never closed`, open);
    const typeStart = this.i;
    const type = this.identifier();
    switch (type) {
      case '':
        this.fail(`{${name}} has no type after its comma`, open);
        break;
      case 'number':
      case 'date':
      case 'time':
        this.bumpSpace();
        if (this.bumpIf(',')) {
          this.bumpSpace();
          const style = this.simpleStyle().trimEnd();
          if (!style) this.fail(`{${name}, ${type}} has an empty style`, open);
          if (style.startsWith('::')) checkSkeleton(style.slice(2).trimStart(), name, type, open);
        }
        if (!this.bumpIf('}')) this.fail(`{${name}, ${type}} is never closed`, open);
        return { type, name };
      case 'plural':
      case 'selectordinal':
      case 'select':
        return this.choice(open, name, type, depth, inTag);
      default:
        this.fail(`{${name}} has an unknown type "${type}"`, typeStart);
    }
  }

  // A style runs to the `}` that closes the argument; quoted text and nested
  // braces inside it are skipped.
  simpleStyle() {
    const start = this.i;
    let nested = 0;
    while (!this.eof()) {
      const c = this.code();
      if (c === 0x27) {
        const quote = this.i;
        this.bump();
        const end = this.s.indexOf("'", this.i);
        if (end < 0) this.fail('a style has an unterminated quote', quote);
        this.i = end + 1;
      } else if (c === 0x7b) {
        nested += 1;
        this.bump();
      } else if (c === 0x7d) {
        if (nested === 0) break;
        nested -= 1;
        this.bump();
      } else {
        this.bump();
      }
    }
    return this.s.slice(start, this.i);
  }

  choice(open: number, name: string, type: 'select' | PluralType, depth: number, inTag: boolean): Element {
    this.bumpSpace();
    if (!this.bumpIf(',')) this.fail(`{${name}, ${type}} needs a comma before its branches`, open);
    this.bumpSpace();
    let selector = this.identifier();
    let offset = 0;
    if (type !== 'select' && selector === 'offset') {
      if (!this.bumpIf(':')) this.fail(`{${name}, ${type}} has an offset with no value`, open);
      this.bumpSpace();
      DECIMAL.lastIndex = this.i;
      const match = DECIMAL.exec(this.s);
      if (!match) this.fail(`{${name}, ${type}} has an offset that is not a whole number`, open);
      this.i += match[0].length;
      offset = Number(match[0]);
      this.bumpSpace();
      selector = this.identifier();
    }
    const options = new Map<string, Element[]>();
    for (;;) {
      if (!selector) {
        if (type === 'select' || this.code() !== 0x3d) break;
        const at = this.i;
        this.bump();
        DECIMAL.lastIndex = this.i;
        const match = DECIMAL.exec(this.s);
        if (!match) this.fail(`{${name}, ${type}} has an exact branch with no number`, at);
        this.i += match[0].length;
        selector = this.s.slice(at, this.i);
      }
      if (options.has(selector)) this.fail(`{${name}, ${type}} has the branch "${selector}" twice`, open);
      this.bumpSpace();
      const branchOpen = this.i;
      if (!this.bumpIf('{')) this.fail(`{${name}, ${type}}: the branch "${selector}" has no {...}`, branchOpen);
      const value = this.message(depth + 1, type, inTag);
      if (!this.bumpIf('}')) this.fail(`{${name}, ${type}}: the branch "${selector}" is never closed`, branchOpen);
      options.set(selector, value);
      this.bumpSpace();
      selector = this.identifier();
    }
    if (options.size === 0) this.fail(`{${name}, ${type}} has no branches`, open);
    if (!options.has('other')) this.fail(`{${name}, ${type}} has no "other" branch, which ICU requires`, open);
    if (!this.bumpIf('}')) this.fail(`{${name}, ${type}} is never closed`, open);
    return { type, name, offset, options };
  }
}

/** Parses a message; throws IcuSyntaxError for one next-intl would refuse. */
export function parseMessage(message: string): Element[] {
  return new Parser(message).message(0, '', false);
}

/**
 * What a message asks of the code that renders it.
 *  - args: name -> the set of types it is used as (argument, number, date,
 *    time, plural, selectordinal, select). `argument` is a plain {name}.
 *  - tags: the rich-text tag names.
 *  - selects: name -> the set of branch keys over every select on it.
 *  - plurals: each plural and selectordinal, nested ones included, with its
 *    branch keys.
 */
export function signature(elements: Element[]): Signature {
  const sig: Signature = { args: new Map(), tags: new Set(), selects: new Map(), plurals: [] };
  const addArg = (name: string, type: ArgumentType) => {
    if (!sig.args.has(name)) sig.args.set(name, new Set());
    sig.args.get(name)!.add(type);
  };
  const walk = (els: Element[]) => {
    for (const el of els) {
      switch (el.type) {
        case 'argument':
        case 'number':
        case 'date':
        case 'time':
          addArg(el.name, el.type);
          break;
        case 'plural':
        case 'selectordinal':
        case 'select':
          addArg(el.name, el.type);
          if (el.type === 'select') {
            if (!sig.selects.has(el.name)) sig.selects.set(el.name, new Set());
            for (const key of el.options.keys()) sig.selects.get(el.name)!.add(key);
          } else {
            sig.plurals.push({ name: el.name, type: el.type, branches: [...el.options.keys()] });
          }
          for (const branch of el.options.values()) walk(branch);
          break;
        case 'tag':
          sig.tags.add(el.name);
          walk(el.children);
          break;
        default:
          break;
      }
    }
  };
  walk(elements);
  return sig;
}
