# Releasing

Releases are cut by [Release Please](https://github.com/googleapis/release-please) in `.github/workflows/release.yml`. On every push to `main` it updates a release pull request with the next version and its `CHANGELOG.md` entry. There is one version for everything: the Rust workspace (`Cargo.toml`), and the whatsmeow, Baileys and template connectors are bumped together. Merging that pull request tags `vX.Y.Z` and publishes the GitHub Release, which starts:

- `.github/workflows/binaries.yml`: archives for Windows, Linux and macOS (x64 and ARM64), each with `orca-relay` (Telegram, whatsapp-rust and TLS built in), `whatsmeow-connector`, the README, the license and the example settings, plus the source of the Baileys and template connectors. On a public repository the system archives get a build provenance attestation; the source archives have none.
- `.github/workflows/images.yml`: the optional container image `ghcr.io/<owner>/orca-relay` for linux/amd64 and linux/arm64, with a provenance attestation, and its section in the release notes.

Versions follow [Conventional Commits](https://www.conventionalcommits.org/): `feat` bumps the minor version, `fix` the patch version, and before 1.0 a breaking change bumps the minor version. `Cargo.lock` records the workspace crates' versions too: the release workflow's lockfile job commits the matching `Cargo.lock` to the release PR (`scripts/sync-lockfile.sh`), and CI's first step fails any PR whose `Cargo.lock` does not match its manifests, so a release PR is merged only once that sync landed and CI is green.

The release PR updates the plugin manifest version along with the relay. Orca handles distribution and updates for the plugin according to its install source. Users who install only the relay archive or container update that program through their own service or image workflow. Publish the target archives with GitHub's SHA-256 metadata before promoting a plugin version that needs them. The panel's relay upgrade checks `orca-relay paths` for `features.transcriptionSetup` before it restarts an Inside Orca relay. `binaries.yml` and `images.yml` set `ORCA_RELAY_RELEASE` to the tag while they compile, so those programs report `build.official: true`; a program built any other way (including `scripts/build-archive.sh` run by hand) reports a local build, which the panel marks as such.

## The Orca plugin catalog

Orca's [community catalog](https://github.com/stablyai/orca-community-plugins) lists plugins by itself; there is no pull request to open. Its bot finds public repositories with the `orca-plugin` topic and reads the manifest at the newest `vX.Y.Z` tag, so:

- **The first listing** starts when the topic is added. Add it only after a release that holds `orca-plugin.json` (0.3.0 or newer) has all its archives, since the panel installs exactly the relay release of its own version.
- **Every later tag** is submitted as soon as it is pushed. Until `binaries.yml` has uploaded the archives, the panel says the release is not ready yet.
- **A listed version is final**: never move or reuse a tag. Publish a new version instead.
- The result is shown at `https://www.onorca.dev/plugins/jonasbpa/orca-messenger-relay`. A plugin with a worker can be held for review.

The listing's pictures are in `orca-plugin/media/` and named in `orca-plugin.json`. They show the real panel with invented data; make them again when the panel changes visibly.

## GitHub App

Release Please acts through a GitHub App, not `GITHUB_TOKEN`. GitHub does not start workflows for events made with `GITHUB_TOKEN`, so with it the release pull request never gets its CI run and the published release never builds the binaries and the image.

1. Create a GitHub App (Settings → Developer settings → GitHub Apps → New GitHub App) owned by the account or organization that owns the repository. It needs no webhook (uncheck "Active") and no callback URL.
2. Repository permissions:

   | Permission    | Access         |
   | ------------- | -------------- |
   | Contents      | Read and write |
   | Pull requests | Read and write |
   | Issues        | Read and write |
   | Metadata      | Read-only      |

   Issues covers the labels Release Please puts on its pull request. Grant nothing else.

3. Generate a private key for the app and install the app on this repository only ("Only select repositories").
4. In the repository settings (Secrets and variables → Actions) add:

   | Kind     | Name                      | Value                                       |
   | -------- | ------------------------- | ------------------------------------------- |
   | Variable | `RELEASE_APP_ID`          | The app's App ID (its Client ID also works) |
   | Secret   | `RELEASE_APP_PRIVATE_KEY` | The full contents of the `.pem` private key |

The workflow mints a short-lived installation token scoped to this repository with only those permissions, and revokes it when the job ends.

## Without the app

Forks and repositories without the variable or the secret fall back to `GITHUB_TOKEN`, and the run logs a "Release app not configured" warning. Releases still work, with two differences:

- CI does not run on the release pull request. Close and reopen it, or push an empty commit to its branch, to start the checks.
- `release.yml` calls `binaries.yml` and `images.yml` directly after a release, since the release event does not start them.

## Version numbers in the docs

The install commands in `README.md` and `docs/orca-setup.md` name a version. They sit between `<!-- x-release-please-start-version -->` and `<!-- x-release-please-end -->`, and both files are listed in `release-please-config.json`, so the release pull request bumps them. Every `x.y.z` between the markers is replaced: keep other version numbers and IP addresses out of those blocks, and keep the version in a variable rather than in a file name, where `0.2.0-x86_64` would be read as a prerelease and replaced whole.

## Linux archives

The Linux archives support Ubuntu 22.04 (glibc 2.35), Debian 12 (2.36) and newer. A program needs at least the glibc symbols it was linked against, so `scripts/build-archive.sh` compiles and links `orca-relay` in an `ubuntu:22.04` container, on the x64 and ARM64 Ubuntu 24.04 runners. The container is used instead of GitHub's `ubuntu-22.04` runners because those [are retired on April 17, 2027](https://github.com/actions/runner-images/issues/14254). `whatsmeow-connector` is a static Go program and needs no glibc; SQLite and the TLS library are compiled into `orca-relay`, so the archives hold no separate libraries.

`scripts/check-linux-archive.sh` then fails the build, before anything is attested or uploaded, when:

- any program or library in the archive needs a glibc newer than 2.35;
- the programs do not start, or the relay cannot send through `whatsmeow-connector` (in its conformance mode, without network), on Ubuntu 22.04, 24.04 and 26.04 and Debian 12 and 13.

CI runs both scripts on every pull request, for x64 and ARM64. To change the oldest supported system, change the image in the first script, the limit and the systems in the second, and the requirements in `README.md` and `docs/orca-setup.md`.

## Rebuilding

Run the Binaries or Images workflow by hand with an existing tag to rebuild its archives or image. Start Binaries from the same tag (Actions → Run workflow → Use workflow from → Tags), because it runs scripts of the tag it builds:

```sh
gh workflow run binaries.yml --repo jonasbpa/orca-messenger-relay --ref <tag> -f tag=<tag>
```

Started from `main`, the system archives of 0.2.0 fail to build and the published ones stay, since that tag has no build script. Its Linux archives need glibc 2.39 however they are rebuilt.

## Container image in the release notes

GitHub does not attach container packages to a release, so after the image is pushed the Images workflow appends a "Container image" section to the release notes: the pull command, package page, digest, platforms and how to verify its provenance. The section sits between `<!-- orca-relay-container-image:start -->` and `<!-- orca-relay-container-image:end -->` and is replaced on every run, so re-runs never duplicate it and the notes from Release Please stay as they are.

To add or refresh the section for a release whose image already exists, without building or tagging anything, run the workflow with `notes_only`:

```sh
gh workflow run images.yml --repo jonasbpa/orca-messenger-relay -f tag=v0.2.0 -f notes_only=true
```
