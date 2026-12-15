# Maintaining Zen Bonsai

A Zen fork is a patchset against a patchset: Zen patches Firefox, and this fork
patches Zen. Every Firefox version bump moves the ground under both. This
describes what breaks, how to fix it, and how to tell whether a merge was
correct rather than merely textually clean.

## Branch model

`dev` is the product: upstream Zen plus the fork's features. Releases and
packages build from it.

```
upstream/dev ──(dispatched merge)──▶ dev  ← the browser
                                     │
                                     └── feat/space-container-routing
```

`feat/space-container-routing` is held off `dev` because its upstream PR
([#14750](https://github.com/zen-browser/desktop/pull/14750)) is still open, and
keeping it separate keeps that diff small and reviewable. If upstream merges it,
the change arrives back through the next sync and conflicts with the copy
already in `dev`. That conflict is expected and resolves to "already have this".

Everything else upstream declined, the Nix flake
([#14751](https://github.com/zen-browser/desktop/pull/14751)) included, so it
lives on `dev` and there is nothing left to keep reviewable.

Features were merged into `dev` as merge commits rather than squashes, so
`git log --follow` still explains why a given line exists when a Firefox bump
breaks it.

## App identity and versioning

The fork ships as **Zen Bonsai**: its own displayed name (the release brand in
`surfer.json`, mirrored by hand in `nix/zen-browser.nix`'s `surfer-config`) and
its own icon (`configs/branding/release/bonsai.svg`, rendered by
`scripts/gen-bonsai-icons.sh`). Everything that locates files or identifies the
process stays Zen's: `appId` and `binaryName` (`zen`), `MOZ_APP_PROFILE`,
`MOZ_APP_BASENAME`, the vendor and the window class. It is a drop-in
replacement, and an existing Zen profile opens in it unchanged. Two
consequences follow:

The AUR, deb and rpm packages install to the same `/usr/bin/zen`, so each one
declares `conflicts` and `provides` against `zen-browser`. Without that,
installs fail in a way that looks like a packaging bug. They also conflict with
and replace their pre-rename names (`zen-browser-tst`, and
`zen-browser-tst-bin` on the AUR), so an install upgrades in place.

The profile is shared with stock Zen. This fork writes `zen-tree-id` and
`zen-tree-parent-id` into the session; stock Zen reads that session happily but
ignores those attributes, so a round trip through upstream Zen flattens the
tree. Not data loss, but surprising.

Versions follow upstream's tag with a fork suffix: `1.23.2b-bonsai.1`
(releases before the rename used `-tst.N`). The suffix
increments for fork-only fixes between upstream releases. It lands in the git
tag and in `zen-version` in `nix/zen-browser.nix`, which is hand-maintained
because Zen's version lives in its release tag rather than a tracked file.

Before switching from Twilight to stable, compare the new version against the
live feed with Firefox’s `Services.vc.compare`. Firefox sorts `1.26b` before
`1.26t`. The `scripts/bonsai_versions.json` entry for `1.26b-bonsai.2` maps it
to `1.26.0b-bonsai.2` for the compiled application, MAR header, update XML
`appVersion` and Linux packages. Keep the original tag for `displayVersion`,
release URLs and `bonsai_mar.py --version`. Add a matching entry for any later
`1.26b` rebuild. Verify upgrades from the currently published binaries.

## Firefox version used by add-ons

Keep `ZEN_FIREFOX_VERSION` equal to `surfer.json`'s Firefox base version, not
Bonsai's display version. Surfer sets it in its generated mozconfig; the Nix
recipe must export it independently because it bypasses Surfer. Without it,
`AppConstants.ZEN_FIREFOX_VERSION` is empty: add-on update URLs retain unresolved
version placeholders and Mozilla rejects the requests. It also breaks the
version returned by `browser.runtime.getBrowserInfo()`.

Both release packaging and Nix installation inspect `omni.ja` and require the
compiled constant to match `platform.ini`'s `Milestone`. Keep this check enabled
when changing the build or packaging paths.

## Upstream sync

`.github/workflows/merge-upstream-zen.yml` runs on dispatch, not a timer: a
Firefox bump wants a person present to resolve the patch conflicts and run the
regression gate. It attempts `git merge upstream/dev` on a scratch branch and
never touches `dev` directly: a clean merge pushes `sync/upstream-YYYY-MM-DD`
and opens a PR, a conflict opens a PR that says so with the markers left in
place.

It only ever merges, and that is load-bearing rather than stylistic: `dev`
carries the fork's own commits, so anything that moves it non-additively
destroys them.

Keeping the cadence short still matters, timer or not. Four one-week gaps are
much easier than one six-week gap, because Firefox-bump conflicts compound.

Upstream keeps its own build workflows, which this fork deleted: they target
blacksmith and self-hosted runners it does not have. A merge from upstream
reintroduces them, and deleting them again is the correct resolution.

## The five recurring conflict points

Everything fragile is concentrated in five files:

| File | Why it breaks |
|---|---|
| `src/browser/components/tabbrowser/content/tabbrowser-js.patch` | Firefox line numbers shift on every bump |
| `src/browser/components/sessionstore/TabState-sys-mjs.patch` | session-store internals move |
| `src/browser/components/sessionstore/TabAttributes-sys-mjs.patch` | added by the tree-tabs work |
| `src/browser/components/sessionstore/SessionStore-sys-mjs.patch` | restore paths change |
| `surfer.json` | Firefox version bump; upstream also bumps `displayVersion` next to the fork's `brands.release` names. Take upstream's versions, keep the Zen Bonsai names |

### Resolving a patch-file conflict

The 152 to 153 bump produced 51 conflicts in `tabbrowser-js.patch`, of which
exactly one carried real content. The other 50 were shifted `@@` headers. The
procedure that worked:

1. Take upstream's version of the patch file wholesale (`git checkout --ours`).
2. Re-insert the fork's block at the right place.
3. Renumber every subsequent hunk's new-side start by the number of lines added.
4. Validate every hunk: declared `@@ -a,b +c,d @@` counts must match the body,
   where `b` is context plus removed lines and `d` is context plus added lines.

Step 4 is not optional. A patch with wrong counts fails as "corrupt patch" at
import time, long after the merge looks fine. The real proof is that the patch
applies to a fresh Firefox checkout.

## Verification

Run lint against an imported Firefox tree and run the mochitests before merging
the sync branch into `dev`. Do not wait for Garnix checks. Hydra builds the Nix
package from `dev`; it does not validate the sync PR or gate the release:

```bash
devenv shell -- bash -c 'npm test -- tab-tree --headless'
devenv shell -- bash -c 'npm test -- window_sync --headless'
devenv shell -- bash -c 'npm test -- space_routing --headless'
```

Run lint locally the same way when you want it before pushing:

```bash
devenv shell -- bash -c 'npm run lint'
```

Baselines, all measured: lint clean, tab-tree 142/0, window_sync 28/0,
space_routing 23283/0. These decide whether a merge was correct, which a clean
textual merge does not.

Two devenv details are load-bearing for lint. jemalloc is filtered out of
`LD_LIBRARY_PATH`, because it breaks the `uv` that mach uses to build its
virtualenvs, and `zstandard` is in the devenv python, because mach needs it to
extract toolchain archives.

`engine/zen` is a tree of symlinks into `src/zen` created at import time. After
switching branches it can hold dangling links, which make eslint fail with
ENOENT, and be missing links for new files, which then go unlinted silently.

## Distribution

Hydra builds the Nix flake on erdtree. GitHub's runners produce the portable
release artifacts and are separate from Hydra.

The split falls out of one constraint. A Nix build hard-codes store paths into
the ELF:

```
interpreter: /nix/store/…-glibc-2.42-61/lib/ld-linux-x86-64.so.2
rpath:       /nix/store/…-glibc-2.42-61/lib:/nix/store/…-gcc-15.2.0-lib/lib
```

and `bin/zen` is a bash launcher pointing at a store bash. A `.deb` cut from
that will not start on a machine without `/nix/store`. Making it relocatable
means patchelfing the interpreter, rewriting RPATH to `$ORIGIN`, and vendoring
libraries by hand. The GitHub Linux build already produces a conventional,
relocatable tree, so deb and rpm come from there instead.

`.hydra/jobsets.json` tracks `dev` and `hydraJobs.browser` builds the existing
`x86_64-linux` package. The Hydra project is registered from the dotfiles repo.
The flake still exposes other systems for local builds; neither ARM nor macOS
is scheduled by this Hydra jobset.
