// i18n-check. Its scripts are tested directly, and its run step through the
// harness, against catalogs written to a scratch directory: the layouts
// next-intl documents, the mistakes a translation makes, and the plural rules
// of languages with more forms than English.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { REPO_ROOT, cleanUp, findStep, readAction, readWorkflow, runStep, scratchDir } from './harness.ts';
import { loadCatalogs, scanJson } from '../actions/i18n-check/catalog.ts';
import {
  checkCatalogs,
  checkUsage,
  compareSignatures,
  formatProblem,
  hasPluralRules,
  keyMatcher,
  main,
  pluralProblems,
  readConfig,
} from '../actions/i18n-check/check.ts';
import { IcuSyntaxError, parseMessage, signature } from '../actions/i18n-check/icu.ts';
import { collectUsage, findUnknownKeys, findUnusedKeys, listSourceFiles, scanSource, stripComments, type Usage } from '../actions/i18n-check/usage.ts';

afterEach(cleanUp);

/** Writes `files` (relative path -> JSON value or text) under a new scratch directory. */
function tree(files: Record<string, unknown>) {
  const root = scratchDir('i18n-check-');
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
  return root;
}

const sig = (message: string) => signature(parseMessage(message));
const args = (message: string) => Object.fromEntries([...sig(message).args].map(([name, types]) => [name, [...types].sort()]));

function check(files: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) {
  const root = tree(files);
  const config = readConfig({ MESSAGES_DIR: path.join(root, 'messages'), ...env });
  return checkCatalogs(config).problems.map((p) => `${p.level}: ${p.text}`);
}

describe('i18n-check: the ICU parser', () => {
  it('reads plain, number, date and time arguments, and the type of each', () => {
    assert.deepEqual(args('Hi {name}, {count, number} on {day, date, short} at {day, time}'), {
      name: ['argument'],
      count: ['number'],
      day: ['date', 'time'],
    });
  });

  it('reads plural and select branches, and the arguments inside them', () => {
    const s = sig('{count, plural, offset:1 =0 {none} one {# post by {author}} other {# posts}} {g, select, a {A} other {O}}');
    assert.deepEqual([...s.args.keys()].sort(), ['author', 'count', 'g']);
    assert.deepEqual(s.plurals, [{ name: 'count', type: 'plural', branches: ['=0', 'one', 'other'] }]);
    assert.deepEqual([...s.selects.get('g')!], ['a', 'other']);
  });

  it('reads rich-text tags, nested ones included, and leaves a self-closing tag as text', () => {
    const s = sig('Read <terms>the <b>terms</b></terms>, then <br/> {name}');
    assert.deepEqual([...s.tags].sort(), ['b', 'terms']);
    assert.deepEqual([...s.args.keys()], ['name']);
  });

  it('quotes only before syntax characters, as ICU does', () => {
    assert.deepEqual(args("Don't show '{name}', show {real}"), { real: ['argument'] });
    assert.deepEqual(args("It''s {n}"), { n: ['argument'] });
    assert.deepEqual(args("{n, plural, other {'#' and #}}"), { n: ['plural'] });
    assert.deepEqual(args('a < b > c and 5 # 6'), {});
  });

  it('refuses what next-intl refuses to render', () => {
    const refused = {
      '{count, plural, one {# item}}': /no "other" branch/,
      '{g, select, a {A} b {B}}': /no "other" branch/,
      'Hello {name': /never closed/,
      'Hello {}': /empty argument/,
      '<b>bold</i>': /closed by <\/i>/,
      '<b>bold': /never closed/,
      'text</b>': /closing tag with no opening tag/,
      '{n, currency}': /unknown type "currency"/,
      '{n, plural, one {a} one {b} other {c}}': /branch "one" twice/,
      '{n, number, ::}': /empty skeleton/,
      '{n, number, ::currency/}': /empty option/,
      // Parsed by next-intl, but it throws when the message is formatted.
      '{n, number, ::/currency/EUR}': /empty stem/,
      '{n, number, ::/EUR}': /empty stem/,
    };
    for (const [message, error] of Object.entries(refused)) {
      assert.throws(() => parseMessage(message), (e) => e instanceof IcuSyntaxError && error.test(e.message), message);
    }
  });
});

describe('i18n-check: a translation against the source', () => {
  const compare = (source: string, target: string) => compareSignatures(sig(source), sig(target), 'en').map(([level, text]) => `${level}: ${text}`);

  it('accepts a plural where the source has a plain count, and the reverse', () => {
    assert.deepEqual(compare('Get {points} points', '{points, plural, one {# punkt} few {# punkty} many {# punktów} other {# punktu}}'), []);
    assert.deepEqual(compare('{count, plural, one {# item} other {# items}}', '{count, number} 件'), []);
  });

  it('fails an argument or a tag a translation adds or drops', () => {
    assert.deepEqual(compare('Hi {name}', 'Hallo {nmae}'), [
      'error: uses {nmae}, which the en message does not, so the code may not pass it',
      'error: drops {name}, which the en message has',
    ]);
    assert.deepEqual(compare('Read the <link>terms</link>', 'Lies die Bedingungen'), ['error: drops the tag <link> that the en message has']);
    assert.deepEqual(compare('Read the terms', 'Lies die <b>Bedingungen</b>'), [
      'error: uses the tag <b>, which the en message does not, so the code passes nothing for it',
    ]);
  });

  it('warns, without failing, when a translation leaves out a select its language does not need', () => {
    assert.deepEqual(compare('In {kind, select, named {"{place}"} other {{place}}}', 'В «{place}»'), [
      'warning: leaves out the choice {kind, select} that the en message makes',
    ]);
  });

  it('fails an argument used as another kind, and a select whose branches differ', () => {
    assert.deepEqual(compare('{g, select, a {A} other {O}}', '{g}'), ['error: uses {g} as a value or count, where the en message has a select']);
    assert.deepEqual(compare('On {day, date}', 'Am {day}'), ['error: uses {day} as a value or count, where the en message has a date or time']);
    assert.deepEqual(compare('{g, select, female {her} male {his} other {their}}', '{g, select, female {ihr} mael {sein} other {ihr}}'), [
      'error: {g, select} has no branch male, which the en message has',
      'error: {g, select} has the branch mael, which the en message does not',
    ]);
  });
});

describe('i18n-check: catalogs', () => {
  it('reads one file per locale, and a folder per locale with a namespace per file', () => {
    const files = tree({
      'flat/en.json': { home: { title: 'Home' } },
      'flat/de.json': { home: { title: 'Start' } },
      'nested/en/common.json': { save: 'Save' },
      'nested/en/app/home.json': { title: 'Home' },
      'nested/de/common.json': { save: 'Speichern' },
    });
    const flat = loadCatalogs(path.join(files, 'flat'), 'en');
    assert.equal(flat.layout, 'file');
    assert.deepEqual([...flat.locales.keys()], ['de', 'en']);
    const nested = loadCatalogs(path.join(files, 'nested'), 'en');
    assert.equal(nested.layout, 'folder');
    assert.deepEqual([...nested.locales.get('en')!.messages.keys()].sort(), ['app.home.title', 'common.save']);
    assert.deepEqual([...nested.locales.get('de')!.messages.keys()], ['common.save']);
  });

  it('knows the line of every key, and points a duplicate at the copy JSON drops', () => {
    const text = '{\n  "a": {\n    "b": "x",\n    "c": "y",\n    "b": "z"\n  },\n  "d": ["e", {"f": 1}]\n}\n';
    const { lines, duplicates } = scanJson(text);
    assert.equal(lines.get(JSON.stringify(['a', 'c'])), 4);
    assert.equal(lines.get(JSON.stringify(['a', 'b'])), 5);
    assert.equal(lines.get(JSON.stringify(['d'])), 7);
    assert.deepEqual(duplicates, [{ path: ['a', 'b'], line: 3 }]);
  });

  it('lists missing and extra keys per locale, and leaves out complete locales', () => {
    assert.deepEqual(
      check({
        'messages/en.json': { a: 'A', b: 'B' },
        'messages/de.json': { a: 'A', b: 'B' },
        'messages/cs.json': { a: 'A', x: 'X' },
      }),
      ['error: cs: b is in en but missing from cs.', 'error: cs: x is not in en, so no code reads it, or it is misspelt.'],
    );
  });

  it('points a missing key at the source line, and an extra one at the translation line', () => {
    const root = tree({ 'messages/en.json': '{\n  "a": "A",\n  "b": "B"\n}\n', 'messages/de.json': '{\n  "a": "A",\n  "c": "C"\n}\n' });
    const { problems } = checkCatalogs(readConfig({ MESSAGES_DIR: path.join(root, 'messages') }));
    assert.deepEqual(
      problems.map((p) => [path.relative(root, p.file!), p.line, p.title]),
      [
        [path.join('messages', 'en.json'), 3, 'Missing translation'],
        [path.join('messages', 'de.json'), 3, 'Extra key'],
      ],
    );
  });

  it('counts the missing keys of a locale allow-missing names, and still checks the rest of it', () => {
    assert.deepEqual(
      check({ 'messages/en.json': { a: 'A', b: 'Hi {name}' }, 'messages/fr.json': { b: 'Salut {nom}' } }, { ALLOW_MISSING: 'fr' }),
      [
        'error: fr: b uses {nom}, which the en message does not, so the code may not pass it.',
        'error: fr: b drops {name}, which the en message has.',
        'notice: fr: 1 key(s) of en are missing, which allow-missing permits.',
      ],
    );
  });

  it('leaves the keys ignore-keys matches out of every check', () => {
    const files = {
      'messages/en.json': { mail: { subject: { one: '{n} offer', other: '{n} offers' } }, legal: { a: '' } },
      'messages/cs.json': { mail: { subject: { one: '{n} nabídka', few: '{n} nabídky', many: '{n} nabídky', other: '{n} nabídek' } }, legal: {} },
    };
    assert.equal(check(files).length, 4);
    assert.deepEqual(check(files, { IGNORE_KEYS: '**.few **.many legal.*' }), []);
  });

  it('fails an empty message, a value that is not a string, and a message that does not parse, in the source too', () => {
    assert.deepEqual(
      check({ 'messages/en.json': { a: ' ', b: 3, c: '{n, plural, one {#}}', d: ['kept', 'for t.raw'] }, 'messages/de.json': { a: 'A', b: 'B', c: 'C', d: [] } }),
      [
        'error: en: a is empty.',
        'error: en: b is a number, not a string.',
        'error: en: c cannot be parsed: {n, plural} has no "other" branch, which ICU requires (at character 1).',
      ],
    );
  });

  it('fails a duplicate key and a key with a dot in its name', () => {
    const root = tree({ 'messages/en.json': '{\n  "a": "one",\n  "a": "two",\n  "b.c": "dot"\n}\n' });
    assert.deepEqual(
      checkCatalogs(readConfig({ MESSAGES_DIR: path.join(root, 'messages') })).problems.map((p) => [p.title, p.line]),
      [
        ['Duplicate key', 2],
        ['Dot in a key', 4],
      ],
    );
  });

  it('refuses a directory with neither or both layouts for the source locale', () => {
    assert.throws(() => check({ 'messages/de.json': {} }), /neither en\.json nor a en\/ folder/);
    assert.throws(() => check({ 'messages/en.json': {}, 'messages/en/common.json': {} }), /both en\.json and a en\/ folder/);
    assert.throws(() => check({ 'messages/en.json': '{"a": ' }), /is not valid JSON/);
  });
});

describe('i18n-check: plural forms by language', () => {
  const problems = (tag: string, message: string, mode = 'complete') => pluralProblems(tag, sig(message).plurals, mode);

  it('names the forms Czech, Polish and Croatian need beyond one and other', () => {
    const message = '{count, plural, one {# profil} other {# profily}}';
    assert.deepEqual(problems('cs', message), ['{count, plural} has no branch few, which cs selects for whole numbers']);
    assert.deepEqual(problems('pl', message), ['{count, plural} has no branch few, many, which pl selects for whole numbers']);
    assert.deepEqual(problems('hr', message), ['{count, plural} has no branch few, which hr selects for whole numbers']);
    assert.deepEqual(problems('en', message), []);
  });

  it('does not count an exact branch as a form', () => {
    assert.deepEqual(problems('en', '{count, plural, =0 {None} =1 {One} other {#}}'), ['{count, plural} has no branch one, which en selects for whole numbers']);
    assert.deepEqual(problems('en', '{count, plural, =0 {None} one {#} other {#}}'), []);
  });

  it('flags a branch the language never selects, in known mode too', () => {
    assert.deepEqual(problems('zh', '{count, plural, one {# 个} other {# 个}}', 'known'), ['{count, plural} has the branch one, which zh never selects']);
    assert.deepEqual(problems('de', '{count, plural, one {#} few {#} other {#}}', 'known'), ['{count, plural} has the branch few, which de never selects']);
    assert.deepEqual(problems('cs', '{count, plural, one {# fotografie} other {# fotografií}}', 'known'), []);
  });

  it('finds plurals inside a select, a tag and another plural', () => {
    const nested = '{who, select, me {<b>{count, plural, one {#} other {#}}</b>} other {{n, plural, other {{m, plural, one {#} other {#}}}}}}';
    assert.deepEqual(problems('cs', nested), [
      '{count, plural} has no branch few, which cs selects for whole numbers',
      '{n, plural} has no branch one, few, which cs selects for whole numbers',
      '{m, plural} has no branch few, which cs selects for whole numbers',
    ]);
  });

  it('checks selectordinal against the ordinal rules', () => {
    assert.deepEqual(problems('en', '{n, selectordinal, one {#st} other {#th}}'), ['{n, selectordinal} has no branch two, few, which en selects for whole numbers']);
    assert.deepEqual(problems('en', '{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}'), []);
  });

  it('fails a locale Intl has no rules for until locale-tags maps it to its language', () => {
    assert.equal(hasPluralRules('cz'), false);
    assert.equal(hasPluralRules('cs'), true);
    const files = { 'messages/en.json': { n: '{n, plural, one {#} other {#}}' }, 'messages/cz.json': { n: '{n, plural, one {#} other {#}}' } };
    assert.deepEqual(check(files, { PLURAL_CATEGORIES: 'complete' }), [
      'error: cz: Intl has no plural rules for "cz", so its plurals cannot be checked. Map the locale to its language in locale-tags, such as cz=<language>.',
    ]);
    assert.deepEqual(check(files, { PLURAL_CATEGORIES: 'complete', LOCALE_TAGS: 'cz=cs' }), [
      'error: cz: n: {n, plural} has no branch few, which cs selects for whole numbers.',
    ]);
    assert.deepEqual(check(files), []);
  });
});

describe('i18n-check: the keys the code reads', () => {
  it('resolves literal keys against the namespace the translator was opened with', () => {
    const { used } = scanSource(`
      const t = useTranslations('app.dashboard');
      const tCta = await getTranslations('shared.cta');
      const tSeo = await getTranslations({ locale, namespace: 'seo.home' });
      const all = useTranslations();
      t('title'); tCta.rich('upgrade', { b: (c) => c }); tSeo('description'); all('top.level');
    `);
    for (const key of ['app.dashboard.title', 'seo.home.description', 'shared.cta.upgrade', 'top.level']) assert.ok(used.has(key), key);
  });

  it('keeps every namespace one name holds in different functions of a file', () => {
    const { used } = scanSource(`
      async function generateMetadata() { const t = await getTranslations('seo.home'); return t('title'); }
      function Page() { const t = useTranslations('marketing.home'); return t('hero'); }
    `);
    for (const key of ['seo.home.title', 'seo.home.hero', 'marketing.home.title', 'marketing.home.hero']) assert.ok(used.has(key), key);
  });

  it('counts a key kept in a lookup table, but not a t() literal for another namespace', () => {
    const { used } = scanSource(`
      const t = useTranslations('app.upload');
      const tOther = useTranslations('app.signup');
      const LABELS = { sending: 'statusSending' };
      t(LABELS[stage]); tOther('step1Title');
    `);
    assert.ok(used.has('app.upload.statusSending'));
    assert.ok(used.has('app.signup.step1Title'));
    assert.ok(!used.has('app.upload.step1Title'));
  });

  it('narrows a computed key to its literal prefix, and a variable key to the whole namespace', () => {
    const { dynamicPrefixes } = scanSource(`
      const t = useTranslations('app.signup');
      const tErrors = useTranslations('shared.errors');
      const tLegal = useTranslations(\`legal.\${page}\`);
      t(\`traits.\${trait}\`); tErrors(code); t('plans.' + id);
    `);
    assert.deepEqual([...dynamicPrefixes].sort(), ['app.signup.plans.', 'app.signup.traits.', 'legal.', 'shared.errors.']);
  });

  it('cannot see the keys of a translator it hands to other code, so reads them as computed', () => {
    const { dynamicPrefixes } = scanSource(`
      const tUpload = useTranslations('shared.errors.upload');
      const t = useTranslations('notice');
      const tHeader = useTranslations('header');
      setError(errorMessage(err, tUpload, fallback));
      const tRef = useRef(t);
      return <Header t={tHeader} />;
    `);
    assert.deepEqual([...dynamicPrefixes].sort(), ['header.', 'notice.', 'shared.errors.upload.']);
  });

  it('does not take a dependency list for handing a translator on', () => {
    const { dynamicPrefixes } = scanSource(`
      const tAuth = useTranslations('auth.errors');
      return useCallback((code) => tAuth('invalidCode'), [tAuth, locale]);
    `);
    assert.deepEqual([...dynamicPrefixes], []);
  });

  it('finds nothing in a file that opens no translator, or reads through another object', () => {
    assert.equal(scanSource(`const label = 'title'; t('title');`).used.size, 0);
    assert.deepEqual(scanSource(`const t = useTranslations('a'); i18n.t('b');`).reads, []);
  });

  it('skips comments, and keeps a URL in a string', () => {
    const block = "/* t('y') */";
    assert.equal(stripComments(`a // t('x')\nb ${block} c 'https://example.com' d`), `a \nb ${' '.repeat(block.length)} c 'https://example.com' d`);
    assert.deepEqual(scanSource(`const t = useTranslations('a');\n// t('gone')\n{/* t('gone2') */}\nt('kept');`).reads.map((r) => [r.key, r.line]), [['kept', 4]]);
  });

  it('reports literal reads the catalog lacks, but never t.has, and accepts a namespace for t.raw', () => {
    const usage: Usage = { reads: [], used: new Set(), dynamicPrefixes: new Set() };
    const file = scanSource(`
      const t = useTranslations('app');
      t('title'); t('titel'); t.has('maybe'); t.raw('list'); t.raw('nope');
    `);
    usage.reads.push(...file.reads.map((read) => ({ ...read, file: 'app.tsx' })));
    const unknown = findUnknownKeys(usage, new Map([['app.title', {}]]), new Set(['app', 'app.list']));
    assert.deepEqual(unknown.map((r) => r.candidates.join()), ['app.titel', 'app.nope']);
  });

  it('reports keys no file reads, setting aside the ones a computed key may read', () => {
    const usage = { used: new Set(['a.used']), dynamicPrefixes: new Set(['b.traits.']) };
    assert.deepEqual(findUnusedKeys(['a.used', 'a.dead', 'b.traits.kind', 'b.other'], usage), {
      unused: ['a.dead', 'b.other'],
      dynamic: ['b.traits.kind'],
    });
  });

  it('reads every source directory, and skips tests, stories, fixtures, mocks, node_modules and hidden folders', () => {
    const use = (ns: string, key: string) => `const t = useTranslations('${ns}'); t('${key}');`;
    const root = tree({
      'app/src/page.tsx': use('web', 'one'),
      'lib/src/Screen.jsx': use('lib', 'two'),
      'lib/src/server.mjs': use('server', 'three'),
      'lib/src/__tests__/Screen.tsx': use('test', 'x'),
      'lib/src/Screen.test.tsx': use('test', 'y'),
      'lib/src/Button.stories.tsx': use('story', 'z'),
      'lib/src/__fixtures__/messages.ts': use('fixture', 'w'),
      'lib/src/__mocks__/intl.ts': use('mock', 'v'),
      'lib/node_modules/pkg/index.js': use('dep', 'u'),
      'app/.next/server/page.js': use('build', 't'),
      'app/src/notes.md': use('markdown', 's'),
    });
    const usage = collectUsage([path.join(root, 'app'), path.join(root, 'lib')]);
    assert.deepEqual(usage.reads.map((r) => `${r.namespaces[0]}.${r.key}`).sort(), ['lib.two', 'server.three', 'web.one']);
    assert.deepEqual(listSourceFiles(path.join(root, 'lib')).map((f) => path.relative(root, f)), [
      path.join('lib', 'src', 'Screen.jsx'),
      path.join('lib', 'src', 'server.mjs'),
    ]);
  });

  it('reports unknown and unused keys at the level asked for, with dynamic-keys set aside', () => {
    const root = tree({
      'messages/en.json': { app: { title: 'T', dead: 'D' }, pdf: { heading: 'H' } },
      'src/page.tsx': "const t = useTranslations('app');\nt('title');\nt('missing');\n",
    });
    const config = readConfig({
      MESSAGES_DIR: path.join(root, 'messages'),
      SOURCE_DIRS: path.join(root, 'src'),
      UNKNOWN_KEYS: 'error',
      UNUSED_KEYS: 'warn',
      DYNAMIC_KEYS: 'pdf.**',
    });
    const problems = checkUsage(config, checkCatalogs(config).source);
    assert.deepEqual(
      problems.map((p) => [p.level, p.title, path.basename(p.file!), p.line]),
      [
        ['error', 'Unknown key', 'page.tsx', 3],
        ['warning', 'Unused key', 'en.json', 4],
      ],
    );
  });
});

describe('i18n-check: settings and output', () => {
  it('matches * within a segment and ** across segments', () => {
    const matches = keyMatcher(['legal.*', '**.few', 'a.**.z']);
    assert.ok(matches('legal.terms'));
    assert.ok(!matches('legal.terms.title'));
    assert.ok(matches('mail.subject.few'));
    assert.ok(matches('a.b.c.z'));
    assert.ok(!matches('legalese.terms'));
    assert.ok(!keyMatcher([])('anything'));
  });

  it('refuses settings it cannot act on', () => {
    assert.throws(() => readConfig({}), /messages-dir is empty/);
    assert.throws(() => readConfig({ MESSAGES_DIR: 'm', PLURAL_CATEGORIES: 'all' }), /plural-categories must be one of off, known, complete/);
    assert.throws(() => readConfig({ MESSAGES_DIR: 'm', UNUSED_KEYS: 'yes' }), /unused-keys must be one of off, warn, error/);
    assert.throws(() => readConfig({ MESSAGES_DIR: 'm', UNKNOWN_KEYS: 'error' }), /source-dirs, which is empty/);
    assert.throws(() => readConfig({ MESSAGES_DIR: 'm', LOCALE_TAGS: 'cz' }), /not locale=tag/);
  });

  it('escapes a workflow command, so a key cannot end or forge one', () => {
    const line = formatProblem(
      { level: 'error', title: 'Extra key', file: '/repo/messages/de.json', line: 3, text: 'de: 100% wrong\n::error::forged' },
      { actions: true, cwd: '/repo' },
    );
    assert.equal(line, '::error file=messages/de.json,line=3,title=Extra key::de: 100%25 wrong%0A::error::forged');
    assert.equal(formatProblem({ level: 'warning', title: 'T', text: 'plain' }, { actions: false, cwd: '/repo' }), 'warning: plain');
  });

  it('returns 1 on an error, 0 on warnings alone, and writes the step summary', () => {
    const root = tree({
      'messages/en.json': { a: '{kind, select, x {X} other {O}} {name}' },
      'messages/ru.json': { a: '{name}' },
      'summary.md': '',
    });
    const out: string[] = [];
    assert.equal(main({ MESSAGES_DIR: 'messages', GITHUB_STEP_SUMMARY: path.join(root, 'summary.md') }, { cwd: root, log: (l) => out.push(l) }), 0);
    assert.match(out.at(-1)!, /No errors, 1 warning/);
    assert.match(readFileSync(path.join(root, 'summary.md'), 'utf8'), /\| Choice left out \| 1 \|/);
    assert.equal(main({ MESSAGES_DIR: 'nowhere' }, { cwd: root, log: () => {} }), 1);
  });

  it('reports a message nested too deeply to parse instead of crashing', () => {
    const deep = '{n, plural, other {'.repeat(20000) + 'x' + '}}'.repeat(20000);
    const root = tree({ 'messages/en.json': { a: 'A', b: deep }, 'messages/de.json': { a: 'A', b: 'B' } });
    const out: string[] = [];
    assert.equal(main({ MESSAGES_DIR: 'messages' }, { cwd: root, log: (l) => out.push(l) }), 1);
    assert.ok(out.some((l) => /nests too deeply/.test(l)), out.join('\n'));
  });

  it('escapes locale names, which are file names, in its log', () => {
    const root = tree({ 'messages/en.json': { a: 'A' }, 'messages/de.json': { a: 'A' } });
    writeFileSync(path.join(root, 'messages', 'x\n::error::forged.json'), JSON.stringify({ a: 'A' }));
    const out: string[] = [];
    main({ MESSAGES_DIR: 'messages', GITHUB_ACTIONS: 'true' }, { cwd: root, log: (l) => out.push(l) });
    assert.ok(out.every((l) => !l.split('\n').some((part) => part.startsWith('::error::forged'))), out.join('\n'));
  });
});

describe('i18n-check: the action', () => {
  const action = readAction('i18n-check');
  const step = findStep(action, 'Check the translation catalogs');
  const actionPath = path.join(REPO_ROOT, 'actions', 'i18n-check');

  it('passes every input through the environment, never into the script', () => {
    assert.ok(!step.run.includes('${{'), step.run);
    for (const input of Object.keys(action.inputs)) {
      const name = input.toUpperCase().replace(/-/g, '_');
      assert.equal(step.env[name], `\${{ inputs.${input} }}`, input);
    }
  });

  it('fails a pull request whose catalog is out of step, with annotations on its lines', () => {
    const root = tree({
      'apps/web/messages/en.json': '{\n  "greeting": "Hi {name}",\n  "bye": "Bye"\n}\n',
      'apps/web/messages/de.json': '{\n  "greeting": "Hallo {nmae}"\n}\n',
    });
    const r = runStep(step, { cwd: root, env: { GITHUB_ACTION_PATH: actionPath, GITHUB_ACTIONS: 'true', MESSAGES_DIR: 'apps/web/messages', SOURCE_LOCALE: 'en' } });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /::error file=apps\/web\/messages\/en\.json,line=3,title=Missing translation::de: bye is in en but missing from de\./);
    assert.match(r.out, /::error file=apps\/web\/messages\/de\.json,line=2,title=ICU arguments differ::de: greeting uses \{nmae\}/);
  });

  it('passes catalogs in step, with the inputs left at their defaults', () => {
    const root = tree({ 'messages/en/common.json': { save: 'Save' }, 'messages/de/common.json': { save: 'Speichern' } });
    const defaults = Object.fromEntries(
      Object.entries(action.inputs).map(([input, spec]) => [input.toUpperCase().replace(/-/g, '_'), spec.default ?? '']),
    );
    const r = runStep(step, { cwd: root, env: { ...defaults, GITHUB_ACTION_PATH: actionPath, MESSAGES_DIR: 'messages' } });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /2 locale\(s\) \(de, en\) in a folder per locale, source en with 1 key\(s\)\.\nNo errors\./);
  });
});

describe('i18n-check: the reusable workflow', () => {
  const action = readAction('i18n-check');
  const workflow = readWorkflow('i18n-check.yml');
  const step = workflow.jobs.check.steps.find((s) => s.name === 'Check the translation catalogs')!;

  it('pins the action by full commit SHA, since ./actions would resolve in the caller', () => {
    assert.match(step.uses, /^monkilabs\/\.github\/actions\/i18n-check@[0-9a-f]{40}$/);
  });

  it('offers every input of the action, with the same default, and passes each one on', () => {
    // A YAML 1.1 reader (PyYAML) reads the key `on` as the boolean true.
    const inputs = (workflow.on ?? workflow.true).workflow_call.inputs;
    for (const [name, spec] of Object.entries(action.inputs)) {
      assert.ok(inputs[name], `the workflow has no ${name} input`);
      assert.equal(inputs[name].required, spec.required, name);
      assert.equal(inputs[name].default ?? '', spec.default ?? '', name);
      assert.equal(step.with[name], `\${{ inputs.${name} }}`, name);
    }
    assert.deepEqual(Object.keys(step.with).sort(), Object.keys(action.inputs).sort());
  });

  it('reads the repository and nothing more', () => {
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    const checkout = workflow.jobs.check.steps.find((s) => s.name === 'Checkout')!;
    assert.equal(checkout.with['persist-credentials'], false);
    assert.ok(workflow.jobs.check['timeout-minutes']);
  });
});
