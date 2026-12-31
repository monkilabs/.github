// The action's settings, from the environment action.yml sets.

/** A problem with the inputs, the checkout or an answer the run depends on: it ends the run, and nothing is written. */
export class InputError extends Error {}

const MODES = ['record', 'check', 'report'];
const words = (value: string | undefined) => (value ?? '').split(/[\s,]+/).filter(Boolean);

export function readConfig(env: NodeJS.ProcessEnv) {
  const text = (name: string, fallback = '') => (env[name] ?? '').trim() || fallback;
  const mode = text('MODE');
  if (!MODES.includes(mode)) throw new InputError(`mode must be one of ${MODES.join(', ')}, got "${mode}".`);
  const push = text('PUSH', 'false');
  if (!['true', 'false'].includes(push)) throw new InputError(`push must be true or false, got "${push}".`);
  if (push === 'true' && mode !== 'record') throw new InputError('push needs mode: record.');

  const config = {
    mode,
    root: text('UNIT_PATH', '.'),
    ignore: words(env.IGNORE),
    aiAddresses: words(env.AI_ADDRESSES).map((address) => address.toLowerCase()),
    push: push === 'true',
    commitMessage: text('COMMIT_MESSAGE', 'chore: record who built the changed units'),
    defaultBranch: text('DEFAULT_BRANCH'),
    before: text('BEFORE'),
    manifest: text('MANIFEST', 'manifest.yaml'),
    /** The pull request to look at; record mode has none. */
    pull: null as number | null,
    ref: text('GITHUB_REF'),
    sha: text('GITHUB_SHA'),
    api: { url: text('GITHUB_API_URL', 'https://api.github.com'), token: env.API_TOKEN ?? '', repository: text('GITHUB_REPOSITORY') },
  };
  if (!config.api.token) throw new InputError('github-token is empty, and who wrote a commit is read through the GitHub API.');
  if (!/^[\w.-]+\/[\w.-]+$/.test(config.api.repository)) throw new InputError(`GITHUB_REPOSITORY must be owner/name, got "${config.api.repository}".`);
  if (mode !== 'record') {
    const pull = text('PULL_REQUEST');
    if (!/^[1-9]\d*$/.test(pull)) {
      throw new InputError(`mode: ${mode} looks at a pull request, and this run has none. Run it on the pull_request event, or give the pull-request input.`);
    }
    config.pull = Number(pull);
  }
  return config;
}
