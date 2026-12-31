// mutation-score. The select stage runs against real git repositories with a
// pull request's merge commit; the run stage runs a stand-in for the mutation
// tool that writes a report in the shape StrykerJS 10 writes. Both go through
// the action's real step, as a process.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { asPatterns } from '../actions/mutation-score/mutation-score.ts';
import { readFloors, type SelectedUnit } from '../actions/mutation-score/select.ts';
import { REPO_ROOT, cleanUp, findJobStep, findStep, readAction, readWorkflow, runStep, scratchDir } from './harness.ts';

afterEach(cleanUp);

const action = readAction('mutation-score');
const step = findStep(action, 'Measure the mutation score');
const workflow = readWorkflow('mutation-score.yml');

const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
/** Paths and what they hold. */
type Files = Record<string, string>;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();

const write = (root: string, files: Files) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
};
const unit = (dir: string, id: string, risk = 'standard'): Files => ({
  [`${dir}/SPEC.md`]: `---\nid: ${id}\nrisk: ${risk}\nowner: web\n---\n`,
  [`${dir}/unit.json`]: `{"id":"${id}"}\n`,
  [`${dir}/contract.ts`]: 'export {};\n',
  [`${dir}/src/index.ts`]: 'export const a = 1;\n',
  [`${dir}/src/index.test.ts`]: '// a unit test\n',
  [`${dir}/acceptance/a.test.ts`]: '// a test\n',
});

/** A repository with these files, and the merge commit of a pull request that made `changes` to it. */
function repo(files: Files, changes?: Files) {
  const root = scratchDir('mutation-');
  git(root, 'init', '-q', '-b', 'main');
  write(root, files);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'start');
  if (changes) {
    git(root, 'checkout', '-q', '-b', 'pr');
    write(root, changes);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'change');
    git(root, 'checkout', '-q', '--detach', 'main');
    git(root, 'merge', '-q', '--no-ff', '-m', 'merge', 'pr');
  }
  return root;
}

/** Runs the action's step with its defaults and `inputs`, as `stage`. */
function stage(cwd: string, inputs: Record<string, string>, extra: NodeJS.ProcessEnv = {}) {
  const at = scratchDir('mutation-run-');
  const summary = path.join(at, 'summary');
  writeFileSync(summary, '');
  const names = Object.fromEntries(Object.entries(step.env).map(([name, value]) => [/inputs\.([\w-]+)/.exec(value)![1], name]));
  const env: Record<string, string> = {};
  for (const [input, { default: fallback }] of Object.entries(action.inputs)) env[names[input]] = String(fallback ?? '').startsWith('${{') ? 'all' : String(fallback ?? '');
  for (const [input, value] of Object.entries(inputs)) env[names[input]] = value;
  const r = runStep(step, { cwd, env: { GITHUB_ACTIONS: 'true', GITHUB_ACTION_PATH: path.join(REPO_ROOT, 'actions', 'mutation-score'), GITHUB_STEP_SUMMARY: summary, RUNNER_TEMP: at, ...env, ...extra } });
  const outputs: Record<string, string> = Object.fromEntries(r.output.split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return { ...r, outputs, summary: readFileSync(summary, 'utf8'), plan: outputs.plan ? (JSON.parse(readFileSync(outputs.plan, 'utf8')) as { selected: SelectedUnit[] }) : null };
}
const select = (cwd: string, inputs: Record<string, string> = {}) => stage(cwd, { stage: 'select', ...inputs });
const chosen = (r: ReturnType<typeof stage>) => Object.fromEntries((r.plan?.selected ?? []).map(({ id, files }) => [id, files]));

const mutant = (status: string, line = 1, extra = {}) => ({ id: '1', mutatorName: 'EqualityOperator', replacement: 'a > b', status, location: { start: { line, column: 1 }, end: { line, column: 5 } }, ...extra });
const report = (files: Record<string, unknown>, extra = {}) => ({
  schemaVersion: '1.0',
  thresholds: { high: 80, low: 60, break: null },
  files: Object.fromEntries(Object.entries(files).map(([file, mutants]) => [file, { language: 'typescript', source: '', mutants }])),
  ...extra,
});
const times = (n: number, status: string) => Array.from({ length: n }, () => mutant(status));

/** Selects every unit of `files`, then runs a tool that writes `written` and ends with `exit`. */
function measure(
  files: Files,
  written: unknown,
  { exit = 0, at = 'reports/mutation/mutation.json', inputs = {}, before = {} }: { exit?: number; at?: string; inputs?: Record<string, string>; before?: Files } = {},
) {
  const root = repo(files);
  write(root, before);
  const picked = select(root);
  assert.equal(picked.code, 0, picked.out);
  const source = path.join(scratchDir('mutation-tool-'), 'report.json');
  if (written !== undefined) writeFileSync(source, typeof written === 'string' ? written : JSON.stringify(written));
  const command = `${written === undefined ? '' : `mkdir -p "$(dirname ${at})" && cp ${source} ${at}; `}printf '%s' "$MUTATE" > mutate; cp "$MUTATE_FILES" files; exit ${exit}`;
  return { root, ...stage(root, { stage: 'run', plan: picked.outputs.plan, command, ...inputs }) };
}

describe('mutation-score: which units', () => {
  const two: Files = { ...unit('src/cart', 'shop.cart', 'critical'), ...unit('src/tax', 'shop.tax'), README: 'x\n' };

  it('ends at once, with a notice, in a repository without units', () => {
    for (const scope of ['all', 'changed']) {
      const r = select(repo({ README: 'x\n' }), { scope });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /^::notice title=Mutation score::Nothing to measure: this repository has no unit/m);
      assert.deepEqual(r.outputs, { run: 'false', units: '0', plan: '' });
      assert.match(r.summary, /Nothing to measure/);
    }
  });

  it('takes every unit off a pull request, with its code alone', () => {
    const r = select(repo(two));
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(chosen(r), { 'shop.cart': ['src/cart/src/index.ts'], 'shop.tax': ['src/tax/src/index.ts'] });
    assert.equal(r.outputs.run, 'true');
    assert.equal(r.outputs.units, '2');
  });

  it('takes only the units whose code or acceptance tests a pull request changed', () => {
    const cases: [changes: Files, expected: string[]][] = [
      [{ 'src/tax/src/index.ts': 'export const a = 2;\n' }, ['shop.tax']],
      [{ 'src/tax/src/new/deep.ts': 'export const b = 2;\n' }, ['shop.tax']],
      [{ 'src/cart/acceptance/a.test.ts': '// more\n' }, ['shop.cart']],
      [{ 'src/cart/SPEC.md': `${two['src/cart/SPEC.md']}\nMore.\n`, 'src/cart/unit.json': '{"id":"shop.cart","strength":1}\n', 'src/cart/contract.ts': 'export type A = 1;\n', README: 'y\n' }, []],
    ];
    for (const [changes, expected] of cases) {
      const r = select(repo(two, changes), { scope: 'changed' });
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(Object.keys(chosen(r)), expected);
      assert.equal(r.outputs.run, String(expected.length > 0));
      if (expected.length === 0) assert.match(r.out, /::notice .*no unit with code to mutate changed/);
    }
  });

  it('is not misled by what the base branch gained since', () => {
    const root = repo(two, { 'src/tax/src/index.ts': 'export const a = 2;\n' });
    git(root, 'branch', '-f', 'merged');
    git(root, 'checkout', '-q', 'main');
    write(root, { 'src/cart/src/index.ts': 'export const a = 3;\n' });
    git(root, 'commit', '-qam', 'newer');
    git(root, 'checkout', '-q', 'merged');
    assert.deepEqual(Object.keys(chosen(select(root, { scope: 'changed' }))), ['shop.tax']);
  });

  it('refuses a checkout that cannot tell what changed', () => {
    const root = repo(two, { 'src/tax/src/index.ts': 'export const a = 2;\n' });
    const shallow = path.join(scratchDir('mutation-shallow-'), 'clone');
    git(root, 'branch', '-f', 'merged');
    git(root, 'clone', '-q', '--depth=1', '--branch', 'merged', `file://${root}`, shallow);
    const r = select(shallow, { scope: 'changed' });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error title=Mutation score::HEAD is not a merge commit with its parents.*fetch-depth: 2/);
    const deep = path.join(scratchDir('mutation-shallow-'), 'clone');
    git(root, 'clone', '-q', '--depth=2', '--branch', 'merged', `file://${root}`, deep);
    assert.deepEqual(Object.keys(chosen(select(deep, { scope: 'changed' }))), ['shop.tax']);
  });

  it('leaves out files that are not code to mutate, and says when a unit has no other', () => {
    const files = {
      ...unit('src/tax', 'shop.tax'),
      'src/tax/src/a.stories.tsx': '',
      'src/tax/src/types.d.ts': '',
      'src/tax/src/__tests__/b.ts': '',
      'src/tax/src/style.css': '',
      'src/idea/SPEC.md': '---\nid: idea\nrisk: low\nowner: web\n---\n',
    };
    const r = select(repo(files));
    assert.deepEqual(chosen(r), { 'shop.tax': ['src/tax/src/index.ts'] });
    assert.match(r.out, /No code to mutate in idea\./);
    const own = select(repo(files), { extensions: 'css', exclude: '^nothing$' });
    assert.deepEqual(chosen(own), { 'shop.tax': ['src/tax/src/style.css'] });
    assert.match(select(repo(files), { extensions: 'rs' }).out, /::notice .*no unit has code to mutate/);
  });

  it('takes the floors from the manifest, and the starting ones where it says nothing', () => {
    const floors = (manifest: Files) => select(repo({ ...two, ...unit('src/low', 'low', 'low'), ...manifest })).plan!.selected.map(({ id, floor }) => [id, floor]);
    assert.deepEqual(floors({}), [['shop.cart', 80], ['low', null], ['shop.tax', 60]]);
    assert.deepEqual(floors({ 'manifest.yaml': 'mutation_floor: { critical: 90, low: 10 }\n' }), [['shop.cart', 90], ['low', 10], ['shop.tax', 60]]);
    assert.deepEqual(floors({ 'manifest.yaml': 'exceptions: []\n' }), [['shop.cart', 80], ['low', null], ['shop.tax', 60]]);
    for (const [text, message] of [
      ['mutation_floor: 80', /must map a risk/],
      ['mutation_floor: { critcal: 80 }', /names the risk "critcal"/],
      ['mutation_floor: { critical: 800 }', /must be a percentage, got "800"/],
      ['mutation_floor: { critical: "80" }', /must be a percentage/],
      ['mutation_floor: { critical: 80', /Cannot read mutation_floor: line 1/],
    ] as const) {
      assert.throws(() => readFloors(text), message);
    }
  });

  it('refuses inputs it does not know', () => {
    const root = repo(two);
    assert.match(select(root, { scope: 'some' }).out, /scope must be changed or all/);
    assert.match(select(root, { exclude: '(' }).out, /not a regular expression/);
    assert.match(select(root, { path: 'nowhere' }).out, /path "nowhere" does not exist/);
    const r = stage(root, { stage: 'both' });
    assert.equal(r.code, 1);
    assert.match(r.out, /stage must be select or run/);
  });
});

describe('mutation-score: the report', () => {
  const cart = unit('src/cart', 'shop.cart', 'critical');
  const FILE = 'src/cart/src/index.ts';

  it('scores each unit as the tools do, beside its floor, and passes whatever the score', () => {
    const files = { ...cart, ...unit('src/tax', 'shop.tax'), ...unit('src/low', 'shop.low', 'low') };
    const r = measure(files, report({
      // 2 of 4 noticed; what did not compile, crashed or was ignored is left out.
      [FILE]: [mutant('Killed'), mutant('Timeout'), mutant('Survived', 9), mutant('NoCoverage', 7), mutant('CompileError'), mutant('RuntimeError'), mutant('Ignored')],
      'src/tax/src/index.ts': [...times(3, 'Killed'), ...times(2, 'Survived')],
      'src/low/src/index.ts': times(3, 'Survived'),
      'src/elsewhere.ts': times(9, 'Survived'),
    }));
    assert.equal(r.code, 0, r.out);
    assert.match(r.summary, /^\| shop\.cart \| critical \| 50\.0% \| 80% \| \*\*below\*\* \| 2 \| 1 \| 1 \|$/m);
    assert.match(r.summary, /^\| shop\.tax \| standard \| 60\.0% \| 60% \| at or above \| 3 \| 2 \| 0 \|$/m);
    assert.match(r.summary, /^\| shop\.low \| low \| 0\.0% \|  \| no floor \| 0 \| 3 \| 0 \|$/m);
    assert.match(r.summary, /Report only: no score fails this check\./);
    assert.equal((r.out.match(/::warning/g) ?? []).length, 1);
    assert.match(r.out, /^::warning file=src\/cart\/SPEC\.md,line=1,title=Mutation score below the floor::shop\.cart scores 50\.0%25, and the floor for a critical unit is 80%25\. 2 mistakes/m);
    assert.deepEqual(r.outputs, { measured: '3', below: '1' });
  });

  it('lists the survivors by line, and stops before the summary overflows', () => {
    const r = measure(cart, report({ [FILE]: [mutant('Survived', 9, { replacement: 'x</details>|`\n::error::y' }), mutant('NoCoverage', 7)] }));
    assert.match(r.summary, /- src\/cart\/src\/index\.ts:7 EqualityOperator: a \\> b \(no test reaches it\)\n- src\/cart\/src\/index\.ts:9 EqualityOperator: x\\<\/details\\>\\\|\\` ::error::y\n/);
    assert.doesNotMatch(r.out, /::error/);
    const many = measure(cart, report({ [FILE]: times(40, 'Survived') }));
    assert.match(many.summary, /40 survivors/);
    assert.match(many.summary, /- and 15 more, in the report/);
  });

  it('does not round a score up to its floor', () => {
    const r = measure(cart, report({ [FILE]: [...times(7999, 'Killed'), ...times(2001, 'Survived')] }));
    assert.match(r.summary, /\| 79\.9% \| 80% \| \*\*below\*\* \|/);
  });

  it('finds the files of a tool that ran in a package, over several reports', () => {
    const files = { ...unit('packages/a', 'a'), ...unit('packages/b', 'b') };
    const root = repo(files);
    const picked = select(root);
    write(root, {
      'packages/a/r.json': JSON.stringify(report({ 'src/index.ts': [mutant('Killed')] }, { projectRoot: path.join(root, 'packages/a') })),
      // From a container, where the checkout had another path.
      'b.json': JSON.stringify(report({ 'packages/b/src/index.ts': [mutant('Survived')] }, { projectRoot: '/somewhere/else' })),
    });
    const r = stage(root, { stage: 'run', plan: picked.outputs.plan, 'report-path': 'packages/a/out.json b.out.json missing.json', command: 'cp packages/a/r.json packages/a/out.json; cp b.json b.out.json' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /- a \(standard\): 100\.0%, floor 60%/);
    assert.match(r.out, /- b \(standard\): 0\.0%, floor 60%/);
  });
});

describe('mutation-score: a run that measured nothing says so', () => {
  const cart = unit('src/cart', 'shop.cart');
  const FILE = 'src/cart/src/index.ts';
  const error = /^::error title=Mutation score::/m;

  it('fails without a report, whether the command failed or not, and does not take an old one', () => {
    const before = { 'reports/mutation/mutation.json': JSON.stringify(report({ [FILE]: [mutant('Killed')] })) };
    for (const [exit, said] of [[0, 'ended with exit code 0'], [3, 'ended with exit code 3']] as const) {
      const r = measure(cart, undefined, { exit, before });
      assert.equal(r.code, 1);
      assert.match(r.out, error);
      assert.match(r.out, new RegExp(`The command ${said} and wrote no report at reports/mutation/mutation\\.json, so nothing was measured`));
    }
  });

  it('fails on a report it cannot trust', () => {
    for (const [written, message] of [
      ['{', /cannot be read/],
      ['[]', /has no "files"/],
      [{ files: { [FILE]: {} } }, /lists no mutants for src\/cart\/src\/index\.ts/],
      [report({ [FILE]: [mutant('Maybe')] }), /the status "Maybe", which the schema does not know/],
      [report({ [FILE]: [mutant('Killed'), mutant('Pending')] }), /written before every mutant had been tested: shop\.cart/],
    ] as const) {
      const r = measure(cart, written);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, error);
      assert.match(r.out, message);
    }
  });

  it('fails when the command broke before it reached every unit, and still shows what it has', () => {
    const files = { ...cart, ...unit('src/tax', 'shop.tax') };
    const half = report({ [FILE]: [mutant('Killed')] });
    const r = measure(files, half, { exit: 1 });
    assert.equal(r.code, 1);
    assert.match(r.out, /The command ended with exit code 1, and its report has no result for shop\.tax\./);
    assert.match(r.summary, /The run did not measure what it should have/);
    assert.match(r.summary, /^\| shop\.cart \| standard \| 100\.0% /m);
    assert.match(r.summary, /^\| shop\.tax \| standard \|  \| 60% \| \*\*not measured\*\* \|/m);
  });

  it('fails when the report is about other files', () => {
    const r = measure(cart, report({ 'src/other.ts': times(4, 'Killed') }));
    assert.equal(r.code, 1);
    assert.match(r.out, /The report has 4 mutants, and none in the units this run is about\. Does the command pass on \$MUTATE\?/);
    assert.match(r.summary, /\*\*Nothing was measured\.\*\*/);
  });

  it('warns about a unit with nothing to mutate, and does not fail for it', () => {
    const r = measure({ ...cart, ...unit('src/tax', 'shop.tax') }, report({ [FILE]: [mutant('Killed')] }));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^::warning file=src\/tax\/SPEC\.md,line=1,title=Not measured::shop\.tax: the report has no mutant in its code/m);
    const none = measure(cart, report({}));
    assert.equal(none.code, 0, none.out);
    assert.match(none.out, /0 of 1 unit measured\./);
    assert.match(none.summary, /\*\*Nothing was measured\.\*\*/);
  });

  it("passes a tool that fails on a threshold of its own, with a warning", () => {
    const r = measure(cart, report({ [FILE]: [mutant('Survived')] }), { exit: 1 });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^::warning title=Mutation command::The command ended with exit code 1 after it had measured every unit/m);
  });

  it('refuses to run without a command, a report path or a plan', () => {
    const root = repo(cart);
    const { plan } = select(root).outputs;
    for (const [inputs, message] of [
      [{ plan, command: ' ' }, /command is empty/],
      [{ plan, command: 'true', 'report-path': '' }, /report-path is empty/],
      [{ plan: 'nowhere.json', command: 'true' }, /Cannot read the plan "nowhere\.json"/],
    ] as const) {
      const r = stage(root, { stage: 'run', ...inputs });
      assert.equal(r.code, 1);
      assert.match(r.out, message);
    }
  });
});

describe('mutation-score: the files the command gets', () => {
  it("passes them as patterns and as a file, and a name is only ever a name", () => {
    const dir = 'src/[locale]/(shop)/a,b $(touch pwned)`x`';
    const r = measure({ ...unit(dir, 'odd'), [`${dir}/src/é.ts`]: '' }, report({ [`${dir}/src/index.ts`]: [mutant('Killed')] }));
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(r.root, 'mutate'), 'utf8'), 'src/?locale?/?shop?/a?b???touch?pwned??x?/src/index.ts,src/?locale?/?shop?/a?b???touch?pwned??x?/src/é.ts');
    assert.equal(readFileSync(path.join(r.root, 'files'), 'utf8'), `${dir}/src/index.ts\n${dir}/src/é.ts\n`);
    assert.ok(!existsSync(path.join(r.root, 'pwned')));
  });

  it('keeps an ordinary path as it is', () => {
    assert.equal(asPatterns(['apps/web/src/@scope/a-b_c.test+x=1.ts']), 'apps/web/src/@scope/a-b_c.test+x=1.ts');
  });

  it('asks for the file when the names do not fit in a variable', () => {
    const root = repo(unit('src/cart', 'shop.cart'));
    const { plan } = select(root).outputs;
    const choice = JSON.parse(readFileSync(plan, 'utf8'));
    choice.selected[0].files = Array.from({ length: 3000 }, (_, i) => `src/cart/src/a-folder-with-a-long-name/file-${i}.ts`);
    writeFileSync(plan, JSON.stringify(choice));
    const r = stage(root, { stage: 'run', plan, command: 'true "$MUTATE"' });
    assert.equal(r.code, 1);
    assert.match(r.out, /3000 files do not fit in one variable/);
    assert.match(stage(root, { stage: 'run', plan, command: 'wc -l < "$MUTATE_FILES"; echo "[$MUTATE]"' }).out, /^\s*3000\n\[\]$/m);
  });
});

describe('mutation-score: the action and mutation-score.yml', () => {
  const job = workflow.jobs.mutation;
  // PyYAML reads the key `on` as the boolean true; yq keeps it.
  const inputs = (workflow.on ?? workflow.true).workflow_call.inputs;
  const named = (name: string) => job.steps.find((s) => s.name === name)!;

  it('passes every input through the environment, and names every output', () => {
    assert.equal(step.run.trim(), 'node "${GITHUB_ACTION_PATH}/mutation-score.ts"');
    for (const input of Object.keys(action.inputs)) assert.ok(Object.values(step.env).includes(`\${{ inputs.${input} }}`), `${input} reaches the script`);
    const root = repo(unit('src/a', 'a'));
    const names = [...Object.keys(select(root).outputs), 'measured', 'below'];
    assert.deepEqual(Object.keys(action.outputs).sort(), names.sort());
  });

  it('chooses the units first, and does nothing else without one', () => {
    assert.deepEqual(job.steps.map((s) => s.name), ['Checkout', 'Choose the units', 'Setup Node.js', 'Install dependencies', "Add the caller's environment", 'Mutate the units and report']);
    for (const s of job.steps.slice(2)) assert.match(s.if, /^steps\.units\.outputs\.run == 'true'/, s.name);
    assert.deepEqual(named('Checkout').with, { 'fetch-depth': 2, 'persist-credentials': false });
  });

  it('has a time limit and an ARM runner, and may only read', () => {
    assert.equal(inputs.runner.default, 'ubuntu-24.04-arm');
    assert.equal(job['timeout-minutes'], '${{ inputs.timeout-minutes }}');
    assert.equal(inputs['timeout-minutes'].default, 60);
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.equal(job.permissions, undefined);
  });

  it('pins every action by commit SHA, this repository\'s own by one', () => {
    for (const s of job.steps.filter((s) => s.uses)) assert.match(s.uses, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, s.uses);
    assert.equal(named('Choose the units').uses, named('Mutate the units and report').uses);
    assert.match(named('Choose the units').uses, /^monkilabs\/\.github\/actions\/mutation-score@/);
  });

  it('hands both stages their inputs, with the action\'s own defaults', () => {
    const [first, second] = [named('Choose the units').with, named('Mutate the units and report').with];
    assert.equal(first.stage, 'select');
    assert.equal(second.stage, 'run');
    assert.equal(second.plan, '${{ steps.units.outputs.plan }}');
    for (const input of ['path', 'ignore', 'extensions', 'exclude', 'manifest', 'command', 'report-path']) {
      assert.equal({ ...first, ...second }[input], `\${{ inputs.${input} }}`, input);
      if (input !== 'command') assert.equal(inputs[input].default, action.inputs[input].default, input);
    }
    assert.equal(first.scope, undefined, 'the event decides');
    assert.equal(action.inputs.scope.default, "${{ github.event_name == 'pull_request' && 'changed' || 'all' }}");
  });

  it('splices no expression into a script', () => {
    for (const s of job.steps.filter((s) => s.run)) assert.doesNotMatch(s.run, /\$\{\{/, s.name);
  });

  it("adds the caller's environment, and refuses a line that is none", () => {
    const add = findJobStep(workflow, 'mutation', "Add the caller's environment");
    const file = path.join(scratchDir('mutation-env-'), 'env');
    writeFileSync(file, '');
    assert.equal(runStep(add, { env: { GITHUB_ENV: file, EXTRA_ENV: 'A=1\n\nB=x y' } }).code, 0);
    assert.equal(readFileSync(file, 'utf8'), 'A=1\nB=x y\n');
    const r = runStep(add, { env: { GITHUB_ENV: file, EXTRA_ENV: 'A<<END' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /Line 1 of the env input is not NAME=value/);
  });
});
