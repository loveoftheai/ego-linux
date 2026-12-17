# ego-linux — unofficial Linux port of ego-browser

> **Unofficial community port. Not affiliated with, endorsed by, or sponsored by CitroLabs.**
> `ego-lite` and `ego-browser` are projects of CitroLabs (https://github.com/citrolabs/ego-lite).
> This repository contains an original Linux implementation of the `ego-browser` CLI plus a
> CDP-based virtual binding layer that drives a stock Chromium. It reuses CitroLabs'
> MIT-licensed `ego-browser` TypeScript runtime (the SDK bundle under `sdk/` / `vendor/`)
> exactly as its license permits, with attribution below. No proprietary CitroLabs binaries,
> assets, or Chromium builds are included.

## What it is

`ego-browser` is the command-line harness that lets AI agents drive a browser through a
stable set of page tools (`snapshot`, `click`, `fill`, `navigate`, `capture`, …) while
sharing the user's real logged-in sessions inside isolated "spaces". The official
implementation is macOS-only. This port brings the same CLI surface and snapshot format
to Linux, using an ordinary Chromium plus a Node-side virtual `globalThis.ego` binding
layer over CDP.

Verified against the upstream interface (October 2026, see `docs/implementation-notes.zh-CN.md`):

- CLI command set and parameters (`help`, `skill`, `nodejs`, `import`, `upgrade`, `--version`)
- Snapshot format, including `@ref` semantics, frame ids, and `loc=url=` locators
- Space isolation (shared cookie jar within a profile, isolation across profiles)
- Real login-state attach via profile import
- Skill auto-install (`~/.agents/skills/ego-browser`)
- Full end-to-end tasks (navigate → snapshot → fill → click → evaluate)

## Version mapping

| This port | Tracks |
| --- | --- |
| `0.6.0.16-linux.1` (`VERSION`) | ego-lite macOS app `0.6.0.16` behavior + upstream SDK `0.1.0` |
| `0.6.0.16-linux.2` (`VERSION`) | same app behavior line + upstream repo tag `v2.2.0-beta.5` (SDK package version still `0.1.0`); Linux port patch re-applied, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.3` (`VERSION`) | same app behavior line + upstream `dev` head `4471deb` (4 commits past `v2.2.0-beta.5`; SDK package version still `0.1.0`); Linux port patch re-applied, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.4` (`VERSION`) | linux.3 + Justin's `3d6f570` CDP-masking fallback re-applied at SDK source level (was lost in the linux.3 bundle rebuild, which only touched `sdk/index.js` in his commit); see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.5` (`VERSION`) | linux.4 + upstream `dev` head `b201124` (docs only for the SDK: SKILL.md screenshot-timeout/canvas fallback + handOff scope notes, clearing-state.md handoff wording; SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.6` (`VERSION`) | linux.5 + upstream `dev` head `bbd103c` (PR #649 dry-run state + PR #645 named permission prompts: clipboard/local-network/storage-access/window-management/local-fonts/permission-prompt; SKILL.md + `waitForFunction` resolves-to-`true` documentation; SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.7` (`VERSION`) | linux.6 + upstream `dev` head / tag `v2.2.1-beta.1` `3178ca8` (PR #660 version bump 2.2.1; PR #631/#635 CDP sessionId hardening + v1 click iframe translation and viewport guard; SKILL.md usage-guide trim; SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.8` (`VERSION`) | linux.7 + upstream `dev` head / tag `v2.2.1-beta.2` `bd11e52` (PR #674: docs-only — SKILL.md "keep Pages at finish" guidance tightened; no `.ts` behavior change, no new API; SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.9` (`VERSION`) | linux.8 + upstream `dev` head `0882f94` (PR #694: revert of PR #674 — SKILL.md "keep Pages at finish" guidance restored to the linux.7 wording; no `.ts` behavior change, no new API; SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.10` (`VERSION`) | linux.9 + upstream `dev` head / tag `v2.2.1-beta.3` `fa2de6b` (PR #708: v1 element targets reach same-process iframes via `resolveInPageFrames`, OOPIF kept out of the v1 frame retry; PR #703: `finish()` on a claimed space closes it when keep is empty, kept agent tabs remembered via `retainedTargets`; SKILL.md task-space lifecycle guide rewritten — one space per goal across replies, "Starting and ending a reply"; SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.11` (`VERSION`) | linux.10 + upstream release tag `v2.2.1` `f499162` (also `origin/main` HEAD; PR #739 hotfix/release-v2.2.1-beta.3: star-history workflow + README updates + real-world-bench image only — no `package/ego-browser` change, no new API, SDK bundle byte-identical to linux.10; SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.12` (`VERSION`) | linux.11 + upstream `dev` head `654eacc5` (2026-11-21, Merge PR #773; also `origin/release/v2.3.0` HEAD, no v2.3.0 tag yet — dev is a true successor of the linux.11 base `fa2de6b`, not a downgrade: the v2.2.1 release changes sit outside `package/`; SDK gains real fixes — PR #726 orphaned-request pruning on replaced documents, PR #751/#770 subtree snapshot root frameId, PR #688/#734 fill "inserted" classification for code editors, unresponsive-page probe that no longer stops a navigation when the renderer still answers JS, `Page.screencastFrameAck` sessionId allowance, Windows install script; SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.13` (`VERSION`) | linux.12 + upstream `origin/release/v2.3.0` head `82c29f5` (2026-11-24, Merge PR #793; direct successor of the linux.12 base `654eacc5`, no v2.3.0 tag yet — dev head unchanged, latest tag still `v2.2.1` `f499162`); SDK rework — every tab is a Page, no adopt step (PR #785), same-space Pages load in parallel behind a shared/exclusive native gate (PR #793), new end-of-round task-space status line (PR #790), skill re-read after compaction (PR #792); SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.14` (`VERSION`) | linux.13 + upstream `origin/release/v2.3.0` head `ff32478` (2026-11-30, merge of `origin/dev` `b692ba1` + 13 commits; direct successor of the linux.13 base `82c29f5`, no v2.3.0 tag yet — latest tag still `v2.2.1` `f499162`); SDK changes — snapshot first line reduced to the Page it shows (round status line now carries the space summary), `label` accepted on non-pointer actions, snapshot stable locators no longer re-validated, slow wheel input falls back to programmatic scroll, round-status refresh failures explain why a space is `unknown`, task-space label in error messages, cross-site fixture iframes served from `ego-e2e.localhost`, SKILL.md usage guide rewritten; SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.15` (`VERSION`) | linux.14 + upstream `origin/release/v2.3.0` head `9dc590c` (2026-11-30, 3 commits; direct successor of the linux.14 base `ff32478`, no v2.3.0 tag yet — latest tag still `v2.2.1` `f499162`); SDK changes — `Page.waitForLoadState()` now also accepts the state inside the options object (`waitForLoadState({ state, timeout })`, same positional behavior), `claimTaskSpace` summary reworded, SKILL.md waiting guidance rewritten (waiting is conditional again, default to one Page, message-continues-goal clarified); SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.16` (`VERSION`) | linux.15 + upstream beta tag `v2.3.0-beta.1` `31ad301` (2026-12-01, Merge PR #836 of `release/v2.3.0`; direct successor of the linux.15 base `9dc590c`, +3 commits; also `origin/dev` HEAD, `origin/main` still `56589ea8` 2026-11-26); SDK changes — round status suggests reusing a Page once the task has five open (`createdInTask` plumbing in `page-model.ts`, `reuseHint` in `round-status.ts`, +2 tests), SKILL.md "Using several Pages" rewritten (reuse a finished Page with `goto()`, keep at most five open); SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.17` (`VERSION`) | linux.16 + upstream `origin/dev` head `f35c165` (2026-12-04, Merge PR #873; direct successor of the linux.16 base `31ad301`, +14 commits; latest beta tag still `v2.3.0-beta.1` `31ad301`; `origin/main` head `1d6c2e6` 2026-12-04 is date-newer but on the v2.2.1 line — its SDK tree predates the v2.3.0 refactors already in the port, so it is not a forward target); SDK changes — site-learning runtime removed (`src/learning/*` deleted, `siteSkills`/`learnContext`/`runSiteTool` helpers gone, bundled site learnings removed from the entry Skill and the build, `validate:site-skills` script dropped), e2e page-wheel target kept off the nested scroller (PR #862), `npm ci`/`npm run e2e` made to run on Windows (PR #863), e2e runner now invokes `node scripts/build.mjs` directly, `prepare` now installs git hooks via `install-git-hooks.mjs`, plugins npm version bumped to 1.0.1 (not consumed by the port); SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` || `0.6.0.16-linux.18` (`VERSION`) | linux.17 + 1:1 fix round (2026-12-06, no upstream change; same dev head `f35c165`): popup adoption via openerId in the binding layer, dialog/alertdialog refs, cross-origin iframe subtree frameId resolution (CITRO-5220), egoAutomated ping/enable/disable emulation, full Chrome for Testing 155.0.8059.84 as the default browser (desktop UA, real favicon requests, `--window-size=800,743` for a true 800x600 viewport), Linux paste via the page Async Clipboard API, PDF download event routing to the page root, waitForURL/waitForEvent unhandled-rejection guard, launcher `--help` no longer executes commands, README `gotoUrl` correction; official e2e 82/92 → 91/92 (only the headless PDF viewer download remains, see Known gaps); SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.19` (`VERSION`) | linux.18 + PDF viewer download fix (2026-12-06, no upstream change; same dev head `f35c165`): the binding layer now shims the built-in PDF viewer's Save path so a viewer download produces a genuine download-manager download — the viewer's `chrome.fileSystem.chooseEntry` is redirected to post the PDF URL to the parent tab, and the parent tab turns it into a same-origin `<a download>` click (real URL, real filename, real bytes/hash in the download event). Install is navigation-proof (`Page.addScriptToEvaluateOnNewDocument` + immediate evaluate, debounced on target creation/info-change, scoped to the viewer and its parent tab only so other pages' session tracking is untouched) and never resurrects a closed browser connection; official e2e 91/92 → **92/92** (1478 assertions); SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.21` (`VERSION`) | linux.20 + upstream `origin/main` head `aa6659c` (2026-12-08, Merge PR #892; newer than release tag `v2.3.0` `70bc9c5`, direct successor of the linux.20 base `f35c165`, +44 commits): `taskSpace` split into `createTaskSpace`/`useTaskSpace` (`taskSpace` kept, deprecated), multi-match waits, label/control hits, role nth, clearer recovery errors, element-resolver and page-waits rewrites, round-status finish-keeps-Page message, SKILL.md rewritten around create/useTaskSpace + Page reuse + waiting guidance; all six Linux source patches re-applied (page-ledger instance id, browser-runtime masking fallback + download routing, Linux clipboard transaction + paste, page-model waitForURL/waitForEvent/download arm protection); official e2e **92/92** on Chrome 155 locally (1513 assertions), npm test 753/754 (only the known sandbox DNS failure); SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.22` (`VERSION`) | linux.21 + upstream beta tag `v2.3.1-beta.2` `a35d507` (2026-12-15, Merge PR #757; also `origin/dev` HEAD, direct successor of the linux.21 base `aa6659c`, +102 commits; `origin/main` still `aa6659c`): snapshot protocol 2 (PR #950 — the browser renders snapshot text itself, prints the public Page ref ids when `content` is first read via `pageRefIds`, reports each ref's frame provenance and table-row fingerprint, and appends the viewport footer; the binding layer now implements all of it, including the `expectedRowContext` re-check that retires refs from recycled virtualized rows), site plugins (PR #757 — `plugins`/`installPlugin`/`updatePlugin`/`removePlugin`/`runPluginMaintenance` helpers and `page.runPlugin()`, off by default like upstream; enable with `EGO_ENABLE_SITE_PLUGINS=1`, the Linux equivalent of the `chrome://flags` switch, reported through `ego.getFeatures()`), `task.finish({ keep })` now requires the keep option; official e2e **98/98** (1555 assertions, site-plugin cases included with the switch on) on Chrome 155 locally and on Spark ARM (Chrome 153), npm test 874/876 locally (only the known sandbox DNS failure, 1 skipped) and 876/876 on Spark; SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.23` (`VERSION`) | linux.22 + upstream `origin/dev` head `c48d0a0` (2026-12-16, Merge PR #965; direct successor of the linux.22 base `a35d507`, +10 commits; latest tag still `v2.3.1-beta.2` `a35d507`, `origin/main` still `aa6659c`): click/hover/drag hit-tests now follow the caller's `position` offset and a partly covered target is clicked on an exposed part instead of failing at its blocked center (PR #965), every task-space lookup reports a missing space with `EGO_TASK_SPACE_NOT_FOUND` and a next step (PR #966), plugin-store JSON writes retry a rename Windows refuses while a reader holds the file (PR #967), Skill/plugin versions bumped to 2.3.1; binding layer unchanged (all SDK-internal); official e2e **98/98** (1570 assertions) on Chrome 155 locally and on Spark ARM (Chrome 153), npm test 881/882 locally (1 skipped, 0 failed) and 882/882 on Spark; SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `0.6.0.16-linux.20` (`VERSION`) | linux.19 + PDF viewer download shim covers both Save paths (2026-12-06, no upstream change; same dev head `f35c165`): the viewer saves via `window.showSaveFilePicker` on Chrome 153 (`pdfUseShowSaveFilePicker_` true) and via `chrome.fileSystem.chooseEntry` on Chrome 155 (false) — linux.19 only shimmed `chooseEntry`, so the case failed on 153 (verified on Spark ARM: 92/92 there only after the second path was added). The shim now patches both in `PDF_VIEWER_PATCH_SOURCE` (the `showSaveFilePicker` fake returns a writable handle that swallows the viewer's write/close calls while the real download happens in the parent tab); official e2e stays **92/92** on Chrome 155 locally and is 92/92 on Spark ARM (Chrome 153, npm test 726/726); SDK package version still `0.1.0`); Linux port patches re-applied at source level, see `docs/implementation-notes.zh-CN.md` |
| `-linux.N` suffix | Linux-port revision, bumped on every port-side change |

This repository tracks upstream `citrolabs/ego-lite` and is updated when upstream changes.
See "Sync policy" below.

## Quickstart

Requirements: Node.js >= 22 and a Chromium or Chrome build (full Chrome for
Testing is bundled under `tools/browsers/` and used by default; plain
headless-shell also works but never requests declared favicons and brands
itself HeadlessChrome; headed mode needs a full Chrome build).

```sh
git clone https://github.com/loveoftheai/ego-linux.git
cd ego-linux
./bin/ego-browser --version
./bin/ego-browser skill          # print the usage guide
./bin/ego-browser nodejs -e 'await gotoUrl("https://example.com"); console.log(await snapshot())'
```

Install the agent skill into your agent setup:

```sh
./bin/ego-browser skill --help   # see skill installation options
```

Import real login state from an existing browser profile:

```sh
./bin/ego-browser import --help
```

## Layout

```
.
├── ego-browser            # CLI launcher (Node, original implementation)
├── bin/ego-browser         # sh wrapper -> ../ego-browser
├── sdk/                    # MIT upstream SDK bundle (built from citrolabs/ego-lite)
├── vendor/ego-browser/     # vendored copy of the same SDK bundle (offline fallback)
├── src/                    # original Linux binding layer
│   ├── chromium.js        # Chromium process management (shared instance)
│   ├── cdp-transport.js   # CDP WebSocket transport
│   ├── ego-bindings.js    # globalThis.ego virtual binding layer (spaces, tabs, snapshot, CDP)
│   ├── snapshot.js        # snapshot engine (AX tree -> upstream-format text tree)
│   ├── browser-pool.js
│   ├── import-profiles.js
│   ├── first-run.js
│   └── proxy-relay-daemon.js
├── tests/ test-scripts/ test-fixtures/   # smoke + end-to-end checks
├── docs/implementation-notes.zh-CN.md     # detailed reverse-engineering notes (Chinese)
└── VERSION                 # port version
```

`sdk/` is a materialized copy of the upstream SDK bundle (same content as
`vendor/ego-browser/dist/out/`). It is regenerated from upstream on every sync; do not
hand-edit it — port changes belong in `src/` and `ego-browser`.

## Relationship, attribution, and licensing

- **This port's original code** (`ego-browser`, `bin/`, `src/`, tests, docs) is MIT
  licensed — see `LICENSE`. Copyright (c) 2026 ego-linux contributors.
- **Upstream runtime** (`sdk/`, `vendor/ego-browser/`): the `ego-browser` TypeScript
  runtime from CitroLabs' [`ego-lite`](https://github.com/citrolabs/ego-lite), MIT
  licensed, (c) CitroLabs. Included here as a build artifact, unmodified except for
  the Linux port's documented patches (see implementation notes).
- **No affiliation.** This is an independent reimplementation from static analysis of
  the public interface. It is not a CitroLabs product, and nothing here implies
  CitroLabs' endorsement.
- **No proprietary material.** No macOS binaries, no extracted app assets, no Chromium
  fork builds are included. Chromium itself is not bundled; bring your own build.

## Known gaps (non-blocking)

- `animationHighlightMouseToPosition` is an empty implementation in headless mode.
- `includeActionMarks` is accepted and ignored — exactly like upstream: the SDK
  declares the option (`public-api-schema.ts`, default `true`) but no code anywhere
  consumes it to add marks to snapshot text, and the official suite's snapshot
  assertions contain no marks. Inventing a mark format would break existing
  exact-match assertions, so the port keeps the upstream behavior.
- `page.fill()` (and `goto`/`reload`/`selectOption`) accept a `label` option and
  ignore it — declared in the SDK itself (`ignoresLabel: true` in
  `public-api-schema.ts`), not a port deviation.
- `page.keyboard.paste()` works on Linux through the page's Async Clipboard API
  (headless Linux has no system clipboard service); see implementation notes.
- Headed mode requires a full Chrome build. The default browser is the full
  Chrome for Testing 155.0.8059.84, downloaded locally into `tools/browsers/`
  (excluded from the repo and from sync pushes — the repo itself ships no
  browser; fetch it from
  `https://storage.googleapis.com/chrome-for-testing-public/155.0.8059.84/linux64/chrome-linux64.zip`).
  It requests declared favicons, renders the built-in PDF viewer, and presents
  a standard desktop Chrome user agent; plain headless-shell remains the fallback.
- Chromium PDF viewer download works through a binding-layer shim (linux.19,
  extended in linux.20 to both Save paths): stock Chromium's viewer saves via
  `chrome.fileSystem.chooseEntry` (Chrome 155) or `window.showSaveFilePicker`
  (Chrome 153), both of which headless Chrome auto-cancels, so no download is
  ever started. The binding redirects either call to post the PDF URL to the
  parent tab, which turns it into a same-origin `<a download>` click — a
  genuine download-manager download with the real URL, filename, bytes and
  hash, so the official e2e case `Page Chromium PDF viewer download` passes
  headless (92/92). The shim touches only the viewer and its parent tab. See
  `docs/implementation-notes.zh-CN.md` (linux.19, linux.20).

## Sync policy

Upstream is checked daily. When `citrolabs/ego-lite` advances (main line or a newer
release/beta tag), the port is updated to match — runtime bundle rebuilt, binding-layer
behavior re-aligned, verification re-run — and the result is pushed here. A sync that
fails verification is not pushed; the failure is reported instead.
