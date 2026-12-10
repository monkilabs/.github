# monkilabs/.github

Shared GitHub Actions for MonkiLabs repositories: reusable workflows and
composite actions, so a fix to the CI they share lands once. The organization
profile is `profile/README.md`.

Pin what you use here by its full commit SHA, with the version or branch it
stands for in a comment. A tag or a branch can move; a SHA cannot.

```yaml
uses: monkilabs/.github/actions/setup-nx@<40-character SHA> # v1.0.0
```

| Name | Kind | What it does |
| --- | --- | --- |
| [`setup-nx`](#setup-nx) | composite action | Base branch, Node, npm dependencies and the Nx cache for a CI job |
| `notify-webhook` | composite action | Posts a message to a webhook; see the header of `actions/notify-webhook/action.yml` |
| `secret-scan.yml` | reusable workflow | Scans commits for secrets; see the header of `.github/workflows/secret-scan.yml` |

## setup-nx

`actions/setup-nx`. Fetches the base branch for `nx affected`, sets up Node and
npm dependencies, and restores the Nx cache into the checkout. Use it in a job
that runs its own steps around the Nx targets. The header of
`actions/setup-nx/action.yml` says why each Nx cache step is there.

Check out first. Save the Nx cache yourself, as the last step: a composite
action has no post step of its own, and when to save is your policy.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `base-ref` | the pull request's base, else the default branch | Fetched as `origin/<base-ref>`. The default branch is fetched too when it differs. |
| `node-version` | empty | A Node version spec, such as `24`. Wins over `node-version-file`. |
| `node-version-file` | `.nvmrc` | The file that names the Node version. |
| `dependency-cache` | `npm` | `npm`: npm's download cache, and `npm ci` on every run. `node-modules`: node_modules itself, keyed by runner, Node major and `package-lock.json`; `npm ci` runs only on a miss. |
| `nx-cache-key-prefix` | empty | Restores the Nx cache when set. Give each job its own. |

Output: `nx-cache-key`, the key to save the Nx cache under (empty without a
prefix). Secrets: none. npm only: the action runs `npm ci` and keys on
`package-lock.json`.

```yaml
jobs:
  test:
    name: Test
    runs-on: ubuntu-24.04-arm
    timeout-minutes: 20
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@<sha> # v7.0.1
        with:
          fetch-depth: 1

      - name: Set up the Nx workspace
        id: nx
        uses: monkilabs/.github/actions/setup-nx@<sha> # v1.0.0
        with:
          nx-cache-key-prefix: nx-test

      - name: Lint, test and build the affected projects
        env:
          BASE_REF: ${{ github.base_ref }}
        run: npx nx affected -t lint test build --base="origin/$BASE_REF" --head=HEAD

      - name: A check of your own
        run: ./scripts/check-something.sh

      - name: Save the Nx cache
        if: ${{ !cancelled() && steps.nx.outputs.nx-cache-key != '' }}
        uses: actions/cache/save@<sha> # v6.1.0
        with:
          path: |
            .nx/cache
            .nx/workspace-data
          key: ${{ steps.nx.outputs.nx-cache-key }}
```
