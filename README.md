# monkilabs/.github

Shared GitHub Actions for MonkiLabs repositories: reusable workflows and
composite actions, so a fix to the CI they share lands once. The organization
profile is `profile/README.md`.

Pin what you use here by its full commit SHA, with its version in a comment,
which is what [`pin-check.yml`](#pin-checkyml) asks of every pin by default. A
tag or a branch can move; a SHA cannot.

```yaml
uses: monkilabs/.github/actions/setup-nx@<40-character SHA> # v1.0.0
```

Until this repository has release tags, the comment names the pull request
that added what you pin, such as `# monkilabs/.github#7`, and pin-check needs a
`comment-pattern` that accepts it (see its section).

setup-nx and nx-ci expect the Nx workspace and `package-lock.json` at the
repository root: neither has a working-directory input.

| Name | Kind | What it does |
| --- | --- | --- |
| [`nx-ci.yml`](#nx-ciyml) | reusable workflow | Lints, typechecks, tests and builds the Nx projects a change affects |
| [`setup-nx`](#setup-nx) | composite action | Base branch, Node, npm dependencies and the Nx cache for a CI job |
| [`pin-check.yml`](#pin-checkyml) | reusable workflow | Fails when an action is not pinned to a commit SHA with a version comment |
| [`docker-check.yml`](#docker-checkyml) | reusable workflow | Builds a Dockerfile on a pull request, pushing nothing |
| `notify-webhook` | composite action | Posts a message to a webhook; see the header of `actions/notify-webhook/action.yml` |
| `secret-scan.yml` | reusable workflow | Scans commits for secrets; see the header of `.github/workflows/secret-scan.yml` |

## nx-ci.yml

`.github/workflows/nx-ci.yml`. One job, `Nx`. On a pull request it runs
`nx affected` against the pull request's base for each target; on any other
event it runs every project. It saves the Nx cache on the default branch only,
which every pull request can read, so call it on pushes to the default branch
too. Built on [`setup-nx`](#setup-nx); a job that needs steps of its own
between the targets uses that action instead.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `targets` | `lint typecheck test build` | Nx targets, separated by spaces. A project without one skips it. |
| `runner` | `ubuntu-24.04-arm` | Runner label. |
| `timeout-minutes` | `30` | The job's time limit. |
| `node-version-file` | `.nvmrc` | The file that names the Node version. |
| `dependency-cache` | `npm` | `npm` or `node-modules`, as in `setup-nx`. |
| `cache-key-prefix` | `nx-ci` | The Nx cache key's prefix. Give each call its own when one workflow calls this twice. Empty: no Nx cache. |
| `parallel` | `3` | How many Nx tasks run at once. |
| `env` | empty | Extra environment for the targets, one `NAME=value` per line. Not for secrets. |

Secrets: none. Permissions: `contents: read`. The check is named
`<your job's name> / Nx`. Concurrency and draft pull requests are yours to
handle, as below.

```yaml
name: CI

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  push:
    branches: [main]

concurrency:
  group: ci-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  nx:
    name: CI
    if: github.event.pull_request.draft != true
    uses: monkilabs/.github/.github/workflows/nx-ci.yml@<sha> # v1.0.0
    with:
      env: |
        NEXT_PUBLIC_SITE_URL=https://example.com
```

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
| `base-ref` | the pull request's base | Fetched as `origin/<base-ref>`. Empty means the default branch, which is fetched too when it differs. |
| `node-version` | empty | A Node version spec, such as `24`. Wins over `node-version-file`. |
| `node-version-file` | `.nvmrc` | The file that names the Node version. |
| `dependency-cache` | `npm` | `npm`: npm's download cache, and `npm ci` on every run. `node-modules`: node_modules itself, keyed by runner, Node major and `package-lock.json`; `npm ci` runs only on a miss. |
| `nx-cache-key-prefix` | empty | Restores the Nx cache when set. Give each job its own. |

Outputs: `nx-cache-key`, the key to save the Nx cache under (empty without a
prefix), and `default-branch`, the repository's default branch, from the event
or, when the event does not name it (a schedule), from origin. Secrets: none.
npm only: the action runs `npm ci` and keys on `package-lock.json`.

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

      # Pull requests only: github.base_ref is empty on any other event.
      - name: Lint, test and build the affected projects
        if: github.event_name == 'pull_request'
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

## pin-check.yml

`.github/workflows/pin-check.yml`. Fails when a `uses:` line under your
`.github/` names an action or a reusable workflow by anything but a full
commit SHA, or when the comment after the SHA does not start with a version.
Local actions (`./...`) and Docker images (`docker://...`) are skipped. One
job on `ubuntu-slim`, `Actions pinned to commit SHAs`. It reads lines whose
first word is `uses:` or `- uses:`, so it does not see a quoted `"uses":` key
or a flow mapping, and it does check such a line inside a `run:` body.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `path` | `.github` | The directory to scan. |
| `comment-pattern` | `v[0-9]+\.[0-9]+\.[0-9]+` | POSIX extended regex the comment must match, from its start up to a space or its end. |

Secrets: none. Permissions: `contents: read`.

```yaml
jobs:
  pins:
    uses: monkilabs/.github/.github/workflows/pin-check.yml@<sha> # v1.0.0
    with:
      # Also accept a pin of this repository by the pull request that added
      # it, until it has release tags: `# monkilabs/.github#7`.
      comment-pattern: 'v[0-9]+\.[0-9]+\.[0-9]+|monkilabs/\.github#[0-9]+'
```

## docker-check.yml

`.github/workflows/docker-check.yml`. Builds a Dockerfile with Buildx and
pushes nothing: the image goes to the build cache only, and the layers to the
GitHub Actions cache. No registry credentials. Trigger it on the pull requests
that can change the image, with `paths`. One job, `Build <file>`.

Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `file` | `Dockerfile` | The Dockerfile. |
| `context` | `.` | The build context. |
| `target` | empty | The stage to build; empty builds the last. |
| `build-args` | empty | One `NAME=value` per line. Not for secrets: they stay in the image's history. |
| `runner` | `ubuntu-24.04` | Runner label, which sets the architecture. |
| `timeout-minutes` | `20` | The job's time limit. |
| `cache-scope` | from `file` | GitHub Actions cache scope. Give each build of one Dockerfile with different build-args its own. |
| `cache-mode` | `min` | `min` caches the final stage's layers, `max` every stage's. |

Secrets: none. Permissions: `contents: read`.

```yaml
name: Docker build check

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
    paths:
      - 'apps/web/**'
      - '.dockerignore'
      - 'package-lock.json'
      - '.github/workflows/docker-check.yml'

permissions:
  contents: read

jobs:
  web:
    if: github.event.pull_request.draft == false
    uses: monkilabs/.github/.github/workflows/docker-check.yml@<sha> # v1.0.0
    with:
      file: apps/web/Dockerfile
      build-args: |
        NEXT_PUBLIC_SITE_URL=https://example.com
```
