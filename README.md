# actions

Reusable GitHub workflows for container builds and verified pull-request previews.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Quick start](#quick-start) · [Workflows](#workflows) · [Preview comments](#preview-comments) · [Contributing](CONTRIBUTING.md)

## Quick start

Add `.github/workflows/container-main.yml` to an application with a root Dockerfile:

```yaml
name: Build main container

on:
  push:
    branches: [main]
  workflow_dispatch:

jobs:
  build:
    permissions:
      contents: read
      packages: write
    uses: vahor-labs/actions/.github/workflows/main-build.yml@main
```

Publishes Linux AMD64 images to `ghcr.io/<owner>/<repository>` (lowercase).
Uses `GITHUB_TOKEN`; no deployment secrets needed.
The build defaults to `ubuntu-latest`. For trusted builds, set `with.runner`
to a self-hosted Linux runner label or scale set with Docker, Bash and GitHub CLI.

## Workflows

| Workflow | Caller event | Required permissions |
| --- | --- | --- |
| [deploy.yml](.github/workflows/deploy.yml) | Main push, manual dispatch or same-repository PR | `contents: read`, `packages: write` |
| [main-build.yml](.github/workflows/main-build.yml) | Push to `main` or manual dispatch | `contents: read`, `packages: write` |
| [pr-build.yml](.github/workflows/pr-build.yml) | PR opened, synchronized or reopened | `contents: read`, `packages: write`, `pull-requests: write` |
| [image-cleanup.yml](.github/workflows/image-cleanup.yml) | PR closed, schedule or manual dispatch | `contents: read`, `packages: write` |

For `deploy.yml` with `preview: true`, private repositories can set
`with.runner` to a trusted, ephemeral runner scale set. The build and preview
jobs run separately on that scale set. Only the preview job receives
OIDC permissions. Allow its runner environment in the deployment identity
before switching callers. Public previews stay on `ubuntu-latest`.

### Image tags

- **Main:** `sha-<full SHA>`. Only the current head can update `main`.
- **Pull requests:** `pr-<number>-<full head SHA>`, built from the actual PR head.
- **Fork PRs:** build only. No publishing or PR updates.

Deploy by immutable digest, not the mutable `main` tag.

## Preview comments

Use `pull_request` events for [automatic previews](#automatic-pr-previews).
The workflow keeps one status comment per PR. After deployment, it checks
the preview over HTTPS and verifies the PR head is still current. A successful
probe adds a **Visit preview** link to the comment and a link to the job summary.

The default URL is `https://<repository>-<number>.preview.vahor.fr/`.
The workflow lowercases the repository name and replaces dots with hyphens.
For example, PR 42 in `my.app` links to `https://my-app-42.preview.vahor.fr/`.

## Image cleanup

Keep cleanup triggers in the calling repository:

- **PR closed:** delete versions used only by that PR.
- **Schedule or manual dispatch:** delete old, untagged versions.
  Set `older_than_hours` to a non-negative integer string (default `"24"`).

Shared versions are preserved. Builds never delete images.

## Contributing

[Contribution guide](CONTRIBUTING.md) · [Report a bug or request a feature](https://github.com/vahor-labs/actions/issues/new/choose)

## License

[MIT](LICENSE).

## Immutable deployment builds

Call `deploy.yml` to publish a Dockerfile from a private repository without
sharing a registry password. Pass a trusted private runner label in `runner`
if required. The job skips forks and closed PRs. It returns the image digest
reference and source revision for the deployment system. It never receives
cluster credentials or publishes a mutable production tag.

### Automatic PR previews

Call the pinned deployment workflow with `preview: true` on same-repository
PR events `opened`, `synchronize`, `reopened` and `closed`. Grant the caller
`contents: read`, `packages: write`, `pull-requests: write` and `id-token: write`.

The build has no deployment credentials. A fresh hosted job runs the pinned
action without checking out PR code. Set repository variables
`PREVIEW_TRIGGER_IDENTITY` and `PREVIEW_TRIGGER_PROJECT` to the Infisical
identifiers. The identity must trust only the pinned reusable workflow.

Public and private repositories default to `preview.vahor.fr`. Set
`PREVIEW_BASE` only to override the domain. The HTTPS probe and the link
both default to `/`. Set `PREVIEW_HEALTH` for a different probe path and
`PREVIEW_PATH` for a different link, such as `/health` and `/mcp` respectively.

For open PRs, the bot comment records the infrastructure run ID, head SHA
and image digest in a hidden `preview-deploying` marker. If polling times
out, the status stays Deploying. Scheduled dispatches on main check the
existing run before promoting queued images. They skip closed PRs and
superseded revisions. An unavailable API or HTTPS probe leaves the marker
for the next check. A confirmed failure clears it. A full pool restores
the queue marker with the original digest.
