// lib/: what the actions that work on units share. manifest.yaml's reader, the
// split of a unit into its parts, and the escaping of text others wrote.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ManifestError, readManifestKey } from '../lib/manifest.ts';
import { markdown, tidy } from '../lib/text.ts';
import { fileOf, findUnits, ownerOf, partOf } from '../lib/units.ts';
import { cleanUp, scratchDir } from './harness.ts';

afterEach(cleanUp);

const EXCEPTION = { rule: 8, owner: 'jana', reason: 'The session that wrote the code wrote the tests.', until: '2027-03-31' };

describe('lib/manifest: what it reads', () => {
  const read = (text: string, key = 'exceptions') => readManifestKey(text, key);

  it('reads the manifest template, key by key', () => {
    const text = [
      '# Which version of the manifesto this project follows.',
      '',
      'manifesto: "0.3"             # the version',
      'language: typescript',
      'mutation_floor: { critical: 80, standard: 60 }',
      'last_rebuild: null           # { unit: area.unit-name, date: 2027-01-31, passed: true }',
      'exceptions: []',
      '#  - rule: 8',
      '',
    ].join('\n');
    assert.equal(read(text, 'manifesto'), '0.3');
    assert.deepEqual(read(text, 'mutation_floor'), { critical: 80, standard: 60 });
    assert.equal(read(text, 'last_rebuild'), null);
    assert.deepEqual(read(text), []);
    assert.equal(read(text, 'models'), undefined);
  });

  it('reads a list of exceptions, however it is laid out', () => {
    const { rule, owner, reason, until } = EXCEPTION;
    for (const [name, text] of Object.entries({
      indented: `exceptions:\n  - rule: ${rule}\n    owner: ${owner}   # who\n    reason: ${reason}\n\n    until: ${until}\n`,
      'under its key': `exceptions:\n- rule: ${rule}\n  owner: ${owner}\n# between\n  reason: ${reason}\n  until: ${until}\nlanguage: go\n`,
      'in braces': `exceptions:\n  - { rule: ${rule}, owner: "${owner}", reason: '${reason}', until: ${until} }\n`,
      'on one line': `exceptions: [{ rule: ${rule}, owner: ${owner}, reason: ${reason}, until: ${until} }]\n`,
      'with a reason over two lines': `exceptions:\n  - rule: ${rule}\n    owner: ${owner}\n    reason: The session that wrote the code\n      wrote the tests.\n    until: ${until}\n`,
      'with a folded reason': `exceptions:\n  - rule: ${rule}\n    owner: ${owner}\n    reason: >\n      The session that wrote the code\n      wrote the tests.\n    until: ${until}\n`,
      'with Windows line endings and a byte order mark': `\uFEFFexceptions:\r\n  - rule: ${rule}\r\n    owner: ${owner}\r\n    reason: ${reason}\r\n    until: ${until}\r\n`,
    })) {
      assert.deepEqual(read(text), [EXCEPTION], name);
    }
  });

  it('keeps a # and a colon that are part of the text', () => {
    assert.deepEqual(read(`exceptions:\n  - reason: "a: b # c"\n  - reason: 'it''s'\n  - reason: C# and a:b\n`), [
      { reason: 'a: b # c' },
      { reason: "it's" },
      { reason: 'C# and a:b' },
    ]);
  });

  it('reads a missing value as null, not as text', () => {
    assert.deepEqual(read('exceptions:\n  - rule: 8\n    owner:\n    reason: ~\n'), [{ rule: 8, owner: null, reason: null }]);
    assert.equal(read('exceptions:\nlanguage: go\n'), null);
  });
});

describe('lib/manifest: what it refuses', () => {
  it('names the line of what it cannot read, and never guesses', () => {
    for (const [text, message] of [
      ['a: 1\nexceptions: &all []\n', /^line 2: cannot read a value that starts with &/],
      ['exceptions: *all\n', /^line 1: cannot read a value that starts with \*/],
      ['exceptions:\n\t- rule: 8\n', /^line 2: a tab/],
      ['exceptions: [{ rule: 8 }\n', /^line 1: expected a comma or \]/],
      ['exceptions:\n  - reason: "open\n', /^line 2: the " is never closed/],
      ['exceptions: [] later\n', /^line 1: cannot read "later" after the value/],
      ['exceptions:\n  - reason: Rule 8: later\n', /^line 2: "Rule 8: later" holds a colon/],
      ['exceptions:\n  - rule: 8\n    rule: 9\n', /^line 3: the key "rule" is there twice/],
      ['exceptions: []\nexceptions: []\n', /^line 1: the key "exceptions" is there twice/],
      ['exceptions:\n    - rule: 8\n  - rule: 9\n', /^line 3: .* does not line up/],
      ['exceptions: { __proto__: 1 }\n', /^line 1: the key __proto__ is reserved/],
    ] as const) {
      assert.throws(() => readManifestKey(text, 'exceptions'), (error) => error instanceof ManifestError && message.test(error.message), text);
    }
  });

  it('is not troubled by what another key holds', () => {
    assert.deepEqual(readManifestKey('base: &b { a: 1 }\nexceptions: []\nother: *b\n', 'exceptions'), []);
  });
});

describe('lib/units', () => {
  const units = [
    { dir: 'src/shop', dirs: ['src/shop'], id: 'shop', risk: null },
    { dir: 'src/shop/cart', dirs: ['src/shop/cart', 'src/basket'], id: 'shop.cart', risk: null },
  ];
  const owner = (file: string) => {
    const found = ownerOf(file, units);
    return found && `${found.unit.dir} ${found.part}`;
  };

  it('splits a unit into its parts', () => {
    for (const [rest, part] of [
      ['SPEC.md', 'spec'],
      ['unit.json', 'record'],
      ['contract.ts', 'contract'],
      ['contract.yaml', 'contract'],
      ['acceptance/cart.test.ts', 'tests'],
      ['acceptance/helpers/users.ts', 'tests'],
      ['migrations/0001.sql', 'kept'],
      ['content/en.json', 'kept'],
      ['src/content/en.json', 'code'],
      ['src/index.ts', 'code'],
      ['src/contract.ts', 'code'],
      ['docs/SPEC.md', 'code'],
      ['Cart.tsx', 'code'],
    ]) {
      assert.equal(partOf(rest), part, rest);
    }
  });

  it('gives a file to the innermost unit, in its old place too', () => {
    assert.equal(owner('src/shop/index.ts'), 'src/shop code');
    assert.equal(owner('src/shop/cart/acceptance/a.test.ts'), 'src/shop/cart tests');
    assert.equal(owner('src/basket/src/index.ts'), 'src/shop/cart code');
    assert.equal(owner('src/shopping/index.ts'), null);
  });

  it('finds the units of a repository, one at its root included', () => {
    const cwd = scratchDir('units-');
    mkdirSync(path.join(cwd, 'src', 'a'), { recursive: true });
    writeFileSync(path.join(cwd, 'SPEC.md'), '---\nid: app\nrisk: low\nowner: web\n---\n');
    writeFileSync(path.join(cwd, 'src', 'a', 'SPEC.md'), '# No front matter\n');
    const found = findUnits(cwd);
    assert.deepEqual(found, [
      { dir: '', dirs: [''], id: 'app', risk: 'low' },
      { dir: 'src/a', dirs: ['src/a'], id: null, risk: null },
    ]);
    assert.deepEqual(found.map((unit) => fileOf(unit, 'unit.json')), ['unit.json', 'src/a/unit.json']);
    assert.equal(ownerOf('src/b.ts', found)!.unit.id, 'app');
    assert.deepEqual(findUnits(cwd, { ignore: ['src'] }).map((unit) => unit.id), ['app']);
  });
});

describe('lib/text', () => {
  it('puts text on one line, without control or invisible characters', () => {
    assert.equal(tidy(' a\r\n::error::b\u001b[31m\u202e\u2028c '), 'a ::error::b [31m c');
    assert.equal(tidy('x'.repeat(300)).length, 200);
    assert.equal(tidy('a ##[error]b'), 'a ## [error]b');
  });

  it('switches Markdown and HTML off', () => {
    assert.equal(markdown('a|b `c` <img> [x](y)\n# d'), 'a\\|b \\`c\\` \\<img\\> \\[x\\]\\(y\\) \\# d');
  });
});
