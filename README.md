# Sloppy for OpenCode

<p align="center">
  <a href="README.md">English</a> |
  <a href="README_RU.md">Русский</a>
</p>

> **Disclaimer.** This is an independent plugin. It is not affiliated with, endorsed by or maintained by the OpenCode project, Anomaly or the oh-my-pi project.

A server plugin for OpenCode V2. For existing files it offers the Sloppy edit format inside the built-in `patch` and `edit` tools. OpenCode picks the tool for the model. In Code Mode pass the text below to `tools.patch(text)` or `tools.edit(text)`. A direct call takes `{ "input": "..." }` for `edit` and `{ "patchText": "..." }` for `patch`.

```text
@@:open src/config.ts
@@:find
  timeout: 3000,
@@:rep
  timeout: 5000,
```

- `@@:rep` replaces one match; `@@:repn` replaces all matches (word boundaries for identifiers). Several renames fit in one call.
- `@@:before` and `@@:after` insert text next to a unique fragment.
- A `…` line in the search spans a gap and carries it into the replacement.
- `@@:find 42` or `@@:find 40-60` picks a match by line numbers from a `read` in the same session. Coordinates and short renames require a fresh read after writes. Keep one repository per batch. `@@:preview` as the first line shows the diff without writing.
- `@@:symbol Name` or `Class::method` targets a declaration; `@@:rename` needs `opencode-mason` loaded before Sloppy (LSP `references`).
- Create, delete and move files with the standard `*** Begin Patch` … `*** End Patch` in a separate call.

A batch is rejected as a whole before writing on any conflict. If a later file cannot be written, the files already written are put back.

Works with OpenCode V2; checked with OpenCode 2.7.0.

## How it works

Every edit goes through three parts:

- **The oh-my-pi engine**, the native package `@oh-my-pi/pi-natives` 19.9.1: finds the text, replaces it, resolves symbols, compares line changes and checks syntax. Edits give the same result as in oh-my-pi.
- **The Rust sidecar**, a small program in `dist/sidecar/<platform>-<arch>`: splits the batch, checks line numbers, conflicts and limits, moves the change when the file was edited outside, and puts the finished text together. Whatever depends on the text it asks from the engine. Each edit has a process of its own, which ends with the edit.
- **The TypeScript adapter**: OpenCode tools, hooks, permissions, reads, writes and undo.

The repository holds sidecars for `darwin-arm64` and `linux-x64`. The archive in a GitHub release also has `darwin-x64`, `linux-arm64`, `win32-x64` and `win32-arm64`. Without a sidecar for the platform the plugin leaves the built-in tools as they are and says so in the log.

## Install

```json
{
  "package": "git+ssh://git@github.com/drode1/opencode-sloppy.git#vX.Y.Z",
  "options": {
    "patch": true,
    "edit": true,
    "preferEditOverWrite": true,
    "legacyCompatibility": true,
    "diagnostics": "compact",
    "profile": "auto",
    "nativeFallback": true,
    "metrics": true
  }
}
```

Install and update the plugin from the Git package in `opencode.json` using SSH and a published tag. The tag points to a commit that contains `dist/`. Do not clone or copy plugin files manually, do not install through a Desktop plugin directory override, and do not delete plugin directories to upgrade.

## Options

- `patch`, `edit`: turn each adapter on or off.
- `preferEditOverWrite`: changes the `write` hint while `edit` is on.
- `legacyCompatibility`: accepts old `edit` objects without turning exact search into fuzzy search.
- `diagnostics`: `compact` (900 characters) or `full` (4000).
- `profile`: `auto`, `compact`, `standard`, `guided`, `native` or `legacy` (adapters and stats off).
- `nativeFallback`: lets `auto` recommend the native syntax when real usage shows it works better.
- `metrics`: local numeric aggregates and the automatic profile pinned by a hashed session/model/mode key across restarts (tasks, successes, calls, errors, bytes, tokens); no texts or paths.

## Rollback

To roll back, change the versioned tag in the same `git+ssh://` `package` entry in `opencode.json` to a previously published tag, then restart OpenCode. Rollback uses the same Git package and versioned ref, so there is no manual cloning, no Desktop plugin directory override, and no deletion of plugin folders. To list published tags without cloning the repository:

```sh
git ls-remote --tags git@github.com:drode1/opencode-sloppy.git 'refs/tags/v*'
```

## Checks

```sh
npm ci
npm run check
bun scripts/bench.ts
```

`npm run check` builds the sidecar for this platform, so it needs the Rust version from `rust-toolchain.toml`. It also checks that every sidecar in `dist/` was built from the current Rust sources. After a change in `src/*.rs`, run `npm run sidecar:build` on a Mac and commit `dist/sidecar/darwin-arm64`: the release job rebuilds only `linux-x64` and stops when the Mac one is outdated.

## License

MIT, see [LICENSE](LICENSE).

## Screenshots

![OpenCode Desktop with demo data: a Sloppy patch changes timeout in demo/config.ts from 3000 to 5000, with a read before and after](docs/screenshots/sloppy-patch.png)
