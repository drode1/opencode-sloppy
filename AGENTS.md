# Release policy

Releases follow [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html): versions are `MAJOR.MINOR.PATCH` and tags are `vMAJOR.MINOR.PATCH`.

## Choosing the version

The public contract is what users and the model rely on: the Sloppy edit syntax, the accepted `patch` and `edit` inputs, plugin options and their defaults, the package entry point, and the supported OpenCode versions.

| Level | When | Example |
| --- | --- | --- |
| MAJOR | An incompatible change to the public contract | Removing or renaming an option, rejecting input that used to work, dropping a supported OpenCode version |
| MINOR | A backward-compatible addition or a deprecation | A new option or Sloppy operator |
| PATCH | A backward-compatible fix or an internal change | A bug fix, a dependency update that keeps the contract |

Use the highest level among all changes since the previous tag. Reset the lower numbers: `1.4.2` becomes `1.5.0` or `2.0.0`.

## Releasing

- The Forgejo CI (`.forgejo/workflows/ci.yml`) releases every push to `main` whose head commit has no `[skip ci]`. It only ever increments PATCH.
- For a MINOR or MAJOR release, run `npm run version:bump -- X.Y.Z` and commit the version files in the same push as the change. CI then tags that version.
- Do not push an incompatible change or a new feature to `main` without that bump, or it is released as a PATCH.
- Put `[skip ci]` in the commit message when a push must not release, such as a documentation-only change. It also skips CI checks, so run them locally.
- Never move, delete or reuse a published tag. Fix a bad release with a new version.
- Run `npm run check` before pushing.
