# Development

What you need to work on Oleafly. The app is a [Tauri 2](https://tauri.app) project: a React + TypeScript + Vite frontend that talks over IPC to a Rust backend. Rust selects a compiler through the `DocumentEngine` interface. LaTeX, Typst, and Markdown use shipped CLI sidecars. Markdown runs the bundled Pandoc executable with the bundled Tectonic executable as its PDF engine.

## Repo layout

```
oleafly-desktop/
├── crates/
│   ├── oleafly-core/       shared Rust project, path, and build-directory policy
│   ├── oleafly-cli/        oleafly commands and native compiler adapter
│   ├── oleafly-agent/      provider-neutral agent runtime
│   ├── oleafly-history/    content-addressed compile checkpoints
│   ├── oleafly-collab-protocol/  messages shared by the app and the collaboration server
│   ├── oleafly-collab/     live collaboration client: shared project document, sync and comments
│   └── oleafly-server/     the collaboration server (Axum and SQLite)
├── src/                    React app shell (stores, Tauri client, UI kit, port adapters)
│   ├── components/         ui (shadcn-style), layout, editor glue, preview panes, ai
│   ├── contributions/      registers rail tabs / commands / AI toolsets into the registry
│   ├── features/           export, import, synctex, citations, converters
│   ├── lib/                tauri wrappers, github, spellcheck, utils, package shims
│   └── store/              zustand stores
├── packages/               @oleafly/* engine packages (consumed as TS source)
│   ├── latex/  latex-intelligence/  ai-core/  ai-tools/  registry/  preflight/
│   ├── editor/  wysiwyg/  preview/  diagram/  templates/  search-query/
│   └── backend-port/  conversion-registry/  i18n-contract/  pdf-to-latex/
├── services/research-workbench/  Python document, journal and evidence service
├── src-tauri/
│   ├── src/                rust: commands, DocumentEngine, config, git, paths, project, synctex
│   ├── binaries/           target-suffixed compiler sidecars
│   ├── resources/          templates, licenses, and pinned runtime archives
│   └── tauri.conf.json
├── scripts/fetch-tectonic.sh
├── scripts/fetch-biber.sh
├── scripts/fetch-pandoc.sh
├── scripts/fetch-typst.sh
├── scripts/fetch-language-servers.mjs
└── docs/
```

The frontend is a pnpm workspace: feature engines live in `packages/*` behind
injected ports, and the app shell wires them together. Read
[Architecture](architecture.md) before touching `packages/`: it
covers the port pattern, the contribution registry, and the alias wiring.

## Prerequisites

- Node.js 22.13+ and pnpm 11.9+ (the exact pnpm version is declared in
  `package.json`)
- Rust via [rustup](https://rustup.rs). The version is pinned in
  `rust-toolchain.toml`, and rustup installs it the first time you run `cargo`
  inside the repo.
- [Tauri 2 system dependencies](https://v2.tauri.app/start/prerequisites/) for your OS
- No system document engines are required. The setup scripts stage the same pinned Tectonic, Biber, Pandoc, and Typst binaries shipped with Oleafly.

The local macOS development setup uses Homebrew for global tools:

```bash
brew install node@22 pnpm@11 python@3.12 uv rustup gh
```

Some formulae are keg-only. Put their executable directories first in both login
and non-login shell configuration:

```bash
export PATH="$(brew --prefix node@22)/bin:$(brew --prefix pnpm@11)/bin:$(brew --prefix python@3.12)/libexec/bin:$(brew --prefix rustup)/bin:$(brew --prefix)/bin:$PATH"
```

This also puts Homebrew's `cargo` and `rustc` proxies ahead of older rustup proxies
in `~/.cargo/bin`; the existing compiler installations remain available. Set
`pnpm_config_pm_on_fail=warn` to keep using the installed Homebrew pnpm within
the required major version instead of downloading another package-manager runtime;
pnpm reports the difference from the exact `packageManager` pin. Keep that repository
pin and the frozen lockfile unchanged. Configure uv with
`python-preference = "only-system"` and `python-downloads = "never"` in its user
`uv.toml`, so project environments use the Homebrew Python rather than an automatic
interpreter download. Homebrew manages rustup; rustup still selects the exact Rust
compiler required by `rust-toolchain.toml`. Maven and a JDK are not Oleafly build
dependencies.

## First run

```bash
pnpm install
host_target="$(rustc -vV | sed -n 's/^host: //p')"
./scripts/fetch-tectonic.sh "$host_target"
./scripts/fetch-biber.sh "$host_target" # pinned Biber 2.17
./scripts/fetch-pandoc.sh "$host_target"
./scripts/fetch-typst.sh "$host_target"
node scripts/stage-windows-vcruntime.mjs # Windows only
pnpm tauri dev
```

Interactive development uses `~/.oleafly-dev` by default, so reset and seed tools
cannot touch the library used by an installed Oleafly app. Set
`OLEAFLY_DATA_DIR` explicitly when you need a different isolated library. The
`pnpm tauri dev` launcher keeps usage visible but does not enforce the overall
Agent time, step, cost or research run-count budgets. Manual stop and per-call
timeouts still apply. Set `OLEAFLY_ACCEPTANCE_DISABLE_RESEARCH_BUDGET_STOP=0` to
check normal budget behavior, or `=1` to disable those budgets in a packaged
acceptance instance. Fetched sidecars under `src-tauri/binaries/` are git-ignored.

On Windows, `stage-windows-vcruntime.mjs` copies Microsoft's
`vcruntime140.dll` into `src-tauri/binaries/`. Typst and TexLab need it and
Windows doesn't include it, so Oleafly installs it next to `Oleafly.exe`. The
script takes the copy from Visual Studio Build Tools, or from `System32` when
that's the only one, and refuses any file Microsoft didn't sign. Windows builds
fail until it has run.

The sidecar scripts fetch only the current host for day-to-day development.
Pass `all` only when preparing every supported target for CI or release work.

TexLab and Tinymist use the separate checksum-pinned language-server fetcher.
Run `pnpm language-servers:fetch` when you need that optional editor
intelligence. Its default installs TexLab under the current user's app-data directory as an
explicit development setup action and stages Tinymist's exact upstream archive
as a Tauri resource. Neither language server is an `externalBin`: TexLab's
GPL object-distribution checklist awaits a
separate maintainer decision, and normal Tauri release builds neither require
nor package it. The app's first-run path must display the pinned license/source
and wait for user consent before downloading. See
[Language-server toolchain](language-server-toolchain.md). `pnpm build` does
not fetch or require any sidecar.

## Journal Workbench service

The optional Journal checks integration uses the Python service in
[`services/research-workbench`](../services/research-workbench/README.md). Install
[uv](https://docs.astral.sh/uv/) and run `pnpm workbench:setup` from this repository root.
This creates a Python 3.12 environment and installs the module with its development and bundle
extras. `pnpm tauri dev` selects it through `OLEAFLY_WORKBENCH_PYTHON`.

Local and internal builds on Apple Silicon stage a self-contained engine with
`pnpm workbench:bundle`; for those builds the normal Tauri hook does this by default and runs the
packaged readiness/isolation test. The engine is a PyInstaller onedir bundle at
`src-tauri/resources/research-workbench/`; its generated files are ignored, and its
`THIRD_PARTY_NOTICES.txt` records the bundled Python and dependency licences. The staging
step seals the bundled Python framework with `APPLE_SIGNING_IDENTITY` when available, or
with an ad-hoc signature for local builds, before Tauri signs the application. The
[macOS bundle file mapping](../src-tauri/tauri.macos.conf.json) copies the directory
as a tree, preserving the signed framework's symlinks.

The public release workflow sets `OLEAFLY_WORKBENCH_BUNDLE_POLICY=public-unbundled`. It
clears any local staging directory, packages no Workbench engine, and verifies that the app
contains neither `rfw-workbench` nor a MuPDF/PyMuPDF library. This is deliberate: bundling
PyMuPDF/MuPDF in a public binary needs either the exact corresponding source and complete
AGPL notices/offer or written commercial clearance, plus a release check that ties that
evidence to the shipped version. Neither path is approved in this checkout. Local bundles
must not be uploaded as public release artifacts. See [Releasing](releasing.md#public-workbench-engine).

Development and internal builds discover a running Workbench by its private descriptor
under the selected library. The desktop checks that instance in the background and starts
its own engine on demand when the library is free. After attaching to an independent
service, the desktop keeps that library selected through an outage. New requests resume
after the same library's restarted instance is verified. The desktop closes its own
process's owner pipe at app exit. A packaged internal build uses the engine in its app
resources when starting a service. Public builds omit the engine and disable service reuse.
An unavailable engine leaves `<OLEAFLY_DATA_DIR>/journal-library` in place for inspection
with a compatible build. See the
[Workbench development guide](../services/research-workbench/docs/engineering/development-guide.md#oleafly-application-and-mcp-connection).

For a local daily installation, set `VITE_LOCAL_WORKBENCH=1` when building the
macOS release. This disables the upstream updater in that build so an upstream
release cannot replace the local Workbench integration. Rebuild from this
checkout to update the local installation. Public releases use their own signing
and update configuration.

The Python module keeps its own `pyproject.toml`, tests and contracts. It does not join the
Cargo or pnpm workspaces. Application data remains outside source control; the source merge
does not relocate existing journal libraries. See the service README for portable tests and
separate environment-bound acceptance checks.

The journal panel can explicitly adopt `.doc` or `.docx` templates. Legacy Word conversion
uses the existing local LibreOffice locator with a private profile and temporary directory.
Strict OOXML imports directly through the same Workbench DOCX normalization used for opening
manuscripts; Transitional bytes pass through unchanged. The selected template retains original
and normalized bytes, conversion provenance, complete package parts and a source-bound
effective-format snapshot from the pinned DOCX core. Workbench owns storage, role/region
comparison, coverage gaps and bounded raw/snapshot/finding queries. See the
[journal contract](../services/research-workbench/contracts/journals/world-contract.json)
and [template architecture](agent/architecture.md#word-模板与有效格式2026-11-14).

The retained DOCX working-copy editor pins `@docx-editor.dev/core`, `react` and
`fonts` to the same version. It loads on demand from both the project file tree
and the Journal checks panel. Those entry points mount the same central
`DocxWorkspaceHost`, share `useDocxWorkspaceStore`, and recognize `.doc` and
`.docx` names case-insensitively. The core has scoped multi-column
paragraph-frame, format-execution, unchanged-entry preservation and OMML
recognition patches. Format execution adds frame/column edits, disjoint font spans
and selected style dependency imports through the existing transaction and fragment
machinery. The OMML patches give the bounded reader and painter matrix, delimiter,
equation-array, function, mathematical alphabet and accent models. Compact editing still refuses
source it cannot preserve; controlled LaTeX writes replace a validated complete formula
through the same transaction and source binding. Unknown math retains a located fallback. Keep readable sources,
installed ESM/CJS patch, declarations and public-API regressions together; see the
[rebuild instructions](../patches/docx-core/README.md) before upgrading.
After upgrading those packages, run `pnpm docx:notices` and check the generated
upstream notices with `node scripts/sync-docx-notices.mjs --check`. Vite lowers
HarfBuzz's async initialization through `vite-plugin-top-level-await`. The shared
Word view supplies the packaged WASM URL before opening an editor, so Vite's dev
prebundling cannot redirect the shaper to a missing binary. The async plugin's scoped
SWC pin follows the upstream compatibility issue linked in `pnpm-workspace.yaml`.
The same workspace file explicitly permits SWC's native-binding installation check
alongside esbuild, so a fresh pnpm install completes without an ignored-build error.
The adapter preserves distribution comments and UTF-8 catalogs, keeps the engine
out of the startup graph, and retains the PDF polyfill import order. Verify with
`src/lib/vite-config.test.ts`, a production build and `pnpm check:performance`.
The desktop and browser builds use one Terser worker to limit peak memory.
On macOS, builds from the same checkout queue automatically, including direct
Vite invocations from independent agent chats. They run at reduced CPU priority
so interactive applications get preference. Keep Rust compilation and broad
typechecking separate from frontend builds on a 16 GB machine. The scoped
[`vite-plugin-top-level-await` patch](../patches/vite-plugin-top-level-await@1.6.0.patch)
retains compact dependency facts and processes chunk ASTs sequentially instead
of retaining every chunk's AST at once. Provider/search icons import their
rendered variants directly so unused brands and UI components never enter the
build graph. After updating the async plugin, regenerate its pnpm patch and
verify async dependency loading with `src/lib/vite-config.test.ts`.
`pnpm build` starts desktop Vite with an 8192 MiB Node heap limit by default.
`pnpm tauri build` uses the same script. An explicit heap limit in
`NODE_OPTIONS` takes precedence, as on smaller CI runners. The limit applies
to the JavaScript heap, not to the build process's total memory.
The project file remains a read-only source. Opening an unmanaged document
imports it into a Workbench working copy and records the path-to-workbench
mapping. **Save** commits the current editor bytes as a new baseline;
**Export** distinguishes current editor bytes (DOCX) from a render of the
retained baseline (PDF). **Versions** reads the ordered manuscript baselines
and verifies the requested source before preview. Restoring uses the normal
fixed-request save and compare-and-swap to create a new baseline. Concurrent
opens are deduplicated, and a later open reads the latest saved baseline.
Same-path, same-source opens restore that working copy, renames follow the
content hash, and an external replacement offers the old draft, an exact draft
for the replacement content, or a new draft. A source with no exact candidate
imports directly; an unavailable old draft does not hide the other choices.
`WorkspaceCenter` keeps source, Word and Journal work surfaces mounted while
navigation hides inactive surfaces. Its host survives the source editor/PDF
layout switches. The shared tab strip routes Word close requests through the
existing save/discard flow; it cannot bypass an in-flight save or check.
`useWorkspaceSurfaceStore` owns navigation only. The existing document and
Workbench stores continue to own sessions, saved versions and journal records.
Journal checks owns manuscript and template selection and historical results.
A check started in Word uses the existing result browser beside that draft.
Rule evidence, retained annotation sources, source-library reviews, version comparisons
and historical-check selection share the controller's request sequence, so a late response cannot
replace the details after another manuscript opens from the file tree.
Submission context and additional requirement sources remain available, while
internal IDs, JSON import/export, raw XML and developer diagnostics have no
controls in the normal Word or Journal views. Coverage uses the domain gap
code to select a readable explanation instead of rendering backend diagnostics.
Journal annotations pass the shared annotation component a target description;
this replaces internal identities in its display and opens retained sources in
the existing journal viewer while preserving stored targets and source bytes.
Source-specific compile/export
and view controls are shown only on the source surface. The existing right-hand
Agent receives a readable, editable request and reads domain records through
its tools rather than asking the user to copy a JSON component.
The font package is excluded from Vite's development dependency optimizer: its
`import.meta.url` assets must resolve beside the installed package, rather than
under `.vite/assets` where missing fonts can return the HTML fallback with status 200.
The development regression verifies actual font bytes, not the response status alone.
The editor's exact-font origin reuses native `system_fonts`,
[fontdb](https://github.com/RazrFalcon/fontdb) and the existing application font-pack
caches. It supplies static standalone TTF/OTF bytes through FontResolver, requiring
the requested family, weight and style. The word font inventory returns family
status without copying font bytes to the webview or writing renderer caches.
Both paths recognize localized family names. They exclude the derived `resolved-fonts`
directory as an installation source. A known family without a supported static
regular face, such as a TTC or variable-only family, is not reported as absent.
The host sets the public shaping ceiling to 64 MiB, matching the per-face admission
ceiling. The probe is family-level, not a guarantee of glyph or face coverage.

Confirmed journal body-font requirements carry exact family names and source evidence
through the existing world/review/version contract. Settings downloads and the Word
panel share catalog, progress and revision state through `useFontPacksStore`.
Concurrent catalog loads are shared; installations and removals run serially.
The existing bounded Core reader separates effective fonts in the live or saved
working copy from unused declarations. A document family or journal requirement
may match a verified OFL pack, but opens, checks and Agent preparation never
start a download. After an explicit install, the store revision triggers a fresh
native probe and public `setFonts()` without reopening the document. A missing
catalog source, failed download or unreadable face remains visible. The preview
maps a short list of known families, following
[Fontconfig's metric aliases](https://github.com/fontconfig/fontconfig/blob/fbe1d59967aabb7b05e785c7a86704a1ece8fa6f/conf.d/30-metric-aliases.conf)
for Latin faces and labeling other substitutions as similar, not equivalent.
The working editor keeps exact faces first. Preview mappings are never written
to DOCX or added to the renderer's exact-face cache. The checker keeps its
existing comparison rules. Oleafly passes the application font-cache roots to Workbench,
which copies current TTF/OTF bytes into each conversion's private `profile/user/fonts` directory.
Native exact face resolution also retains those original bytes and metadata in
`assets/resolved-fonts`, including system-only Latin fonts. Rendering waits for editor
initialization and settled font resolution before snapshotting those caches. Multiple
versions of the same face still require inspecting the actual PDF font evidence.
An exact-font refresh can regenerate the saved PDF when that panel is enabled;
changing a working preview mapping does not invalidate the saved render. Explicit PDF refresh forces conversion,
while an ordinary reopen recovers the latest compatible retained render. Native download/font/round-trip acceptance uses the isolated runner
in [E2E](../e2e/README.md#native-docx-fonts-and-layout). Do not install substitute fonts
as an acceptance prerequisite. Existing Noto installations remain valid when that exact
family is requested.
The exact Microsoft SimSun, SimHei and KaiTi sources in Settings reuse the Fontist-pinned Office for Mac
15.11.1 package. DengXian uses Microsoft's standalone East Asian package. Package extraction
requires `7zz` or `7z` and `tar`; on this Mac use `brew install sevenzip` and the existing tar.
The application checks for 7-Zip before downloading a package. These are local setup prerequisites,
not bundled tools. The shared Office archive is approximately 737 MB and remains cached for
other faces and projects. Interrupted downloads currently restart from the beginning.
For optional static PDF inspection use Homebrew Poppler (`brew install poppler`).
Downloaded archives and extracted faces are SHA-256 checked; package fonts also verify actual
family, PostScript name, weight, style and recorded version. This verifies the catalog source,
without adding a version requirement to a journal rule that only names a family. Source receipts
retain actual versions/hashes; the font UI presents names, versions and provenance. The render record distinguishes supplied cache bytes
from actual PDF font names; same-family versions selected by system and LibreOffice may differ.
DOCX work maintains new UI keys in the Chinese and English catalogs. See the
[desktop Word acceptance](agent/status.md#桌面-word-改稿到导出2026-12-01)
for the verified macOS workflow and platform coverage.

Saved DOCX PDF previews and exports use a locally installed LibreOffice executable. The native bridge checks
`OLEAFLY_LIBREOFFICE`, the configured `soffice` locator, and standard macOS/Windows install
locations; the sidebar also accepts an explicit executable path. Workbench reads only the retained
baseline, creates a private temporary LibreOffice profile below its own library, checks the PDF
signature and page count with its installed PDF reader, and records renderer identity with the
derived bundle. This preview does not need the separate Poppler inspector used for historical
evidence. A missing or non-LibreOffice executable fails the render. WPS remains an optional
external editor/render source and is not required for the embedded flow.

DOCX recovery checkpoints live in the selected application's private data directory.
Startup lists available copies without starting Workbench or loading the editor. Explicit
restore validates the original baseline/source identity and opens unsaved bytes in a fresh
session. A newer retained version blocks an overwrite; the recovery list can save an exact
copy through the native save dialog. Discard requires confirmation and the selected content
hash. Recovery covers the latest completed checkpoint, with a fresh revision/undo history.
The macOS [native recovery acceptance](../e2e/README.md#native-docx-crash-recovery)
uses isolated app and WebKit data, actual process death, retained DOCX bytes and LibreOffice.
Checkpoints also retain explicit task sources and a fixed pending save when present.
Native commit replays the exact bytes and request before the frontend clears the copy;
resume records a new session's explicit recovery edge. An unchanged recovered copy saves
its original bytes. Its first subsequent edit withdraws recovered save attribution;
undo or matching text does not reacquire it. A structured, persisted refusal permits explicit
discard without a Saved receipt; transport, hash and receipt errors retain the fixed request.
While that request is unresolved, later edits stay in memory and do not replace its checkpoint.
The opt-in task-attribution recovery mode
in the same runner exercises both acceptance-before-save death and a committed save
whose response never reaches the frontend, plus a stale request's confirmed refusal and discard.
The owning wire contract is
[`docx_recovery.rs`](../src-tauri/src/docx_recovery.rs).

## Documentation and artifacts

The root [`AGENTS.md`](../AGENTS.md) is the short entry for people and agents
working in the repository; the [documentation index](README.md) routes to the
detailed references.

- Keep one authoritative page for each current fact and update it in place.
  Link to that page instead of copying the same setup, status, or contract into
  another document.
- Treat completed plans, release notes, and verification records as dated
  history. Do not rewrite history to describe later behavior; add a link from
  the current page when the historical scope still matters.
- Create a task report, ledger, or evidence bundle only when the task calls for
  that deliverable. A normal pull request does not need a new report.
- Keep private evidence and local-only material under `.private/` or another
  explicitly ignored path. Public documentation may state a supported
  conclusion without copying private source material or evidence.
- Generated files must be changed through their generator or source data and
  then regenerated in the same change. Record intentional local differences
  from upstream rather than hiding them in a generated file.
- The English root `README.md` is the translation source. Keep translated
  README structures, links, and factual changes synchronized with it.
- Check the documents, links, and generators affected by a documentation
  change. Broader builds and test suites are needed only when behavior changes
  make them relevant; documentation work does not require a fixed approval or
  full-suite run.

## Day-to-day

```bash
pnpm tauri dev          # run the app with hot reload (frontend) + cargo incremental (backend)
pnpm build              # typecheck + build the frontend
pnpm tauri build        # produce a distributable bundle
```

The workspace Cargo configuration defaults to one compilation job, including
Rust builds started by Tauri. This reduces concurrent compiler memory use on
16 GB development machines; a single compiler or linker can still use substantial
memory. Avoid starting another heavy build from a second checkout or chat at the
same time. Use `cargo ... --jobs N` or `CARGO_BUILD_JOBS=N` to override the default
when the machine has capacity. The CI workflow explicitly uses two compilation
jobs on GitHub-hosted runners. This setting does not limit Rust test execution
threads or frontend build memory.

The root [`Cargo.toml`](../Cargo.toml) defines the `dev` and `test` profiles.
Workspace crates keep incremental compilation and line tables for file and line
numbers in backtraces. Non-workspace crates build without debug information or
incremental state. These profiles do not change release builds.

### Build directories and checkouts

Keep one permanent development checkout. The workspace
[Cargo configuration](../.cargo/config.toml) puts compiler output in
`src-tauri/target` relative to each checkout. A short-lived worktree uses its own
output directory, not the main checkout's `target` or a shared binary cache.
Worktrees share the Cargo registry and Git download caches through the same
`CARGO_HOME`. Put both the checkout and its `target` on APFS on macOS, not on an
ExFAT volume. The macOS `pnpm tauri` launcher checks the checkout, the resolved
target, and Cargo's intermediate build directory before starting `dev`, `build`,
or `bundle`. Keep both Cargo output directories inside the owning checkout.

Put new local acceptance runs under the checkout's ignored
`.private/acceptance-runs/`, not beside the checkout. Keep exported deliverables,
input hashes, and evidence there; retire temporary unpacks and build output once
the retained artifact can be read back. Before removing a worktree, preserve any
unmerged branch, tracked or untracked edits, and local acceptance data. Then
remove it through Codex's worktree archival or `git worktree remove`, as
appropriate; do not prune worktrees by age.

For a cache reset, stop processes using the target and preserve any bundle you
need to keep outside `target`. Run `cargo clean --profile dev` from the owning
checkout to remove its dev and test outputs without dropping release outputs or
the download cache. Run `cargo clean --dry-run --profile dev` to preview the
scope. Compare allocated size with `du -sh src-tauri/target` and actual volume
headroom with `df -h .`.

The command-line adapter ships inside the desktop app and has a dedicated
standalone release workflow. Cargo builds it locally as `oleaflyc`, because the
desktop package already owns the name `oleafly` in this workspace. The shipped
command, completions, manual and release archives call it `oleafly`; see
[CLI install](cli.md#install) for current installation paths and compatibility:

```bash
cargo run -p oleafly-cli --bin oleaflyc -- --help
cargo run -p oleafly-cli --bin oleaflyc -- init
cargo run -p oleafly-cli --bin oleaflyc -- build
cargo run -p oleafly-cli --bin oleaflyc -- project info --json
```

`oleafly` works on the current directory unless you pass `-C <path>`. It also
has `watch`, `clean`, and `doctor`. Output is human-readable by default.
`--json` switches to structured output, and watch mode prints newline-delimited
JSON events. Build and watch kill a compiler after 300 seconds unless you pass
`--timeout <seconds>`. The CLI never turns on TeX shell escape. Only the
desktop can, and only through its device-local trust prompt for the system TeX
engine.

`oleafly open [path]` hands a folder to the desktop app, and `oleafly .` is
short for it. A bare `.` or `..`, or an argument with a path separator, opens
that folder. Anything else is still read as a command, so a folder named
`build` opens with `oleafly ./build` or `oleafly open build`. On macOS the CLI
asks Launch Services for the app, and prefers the bundle it ships inside. On
Windows it reads the install folder from the registry. On Linux it starts
`oleafly-desktop`: the desktop binary has that name on Linux so the CLI can own
`oleafly`. Set `OLEAFLY_APP` to a `.app` bundle or an app executable to open a
development build instead.

The .deb and .rpm packages also install `/usr/bin/oleafly`. It's a short
script: with arguments it runs `oleafly-cli`, and with none it starts the app.
Older packages put the app itself at that path, and an older copy that installs
an update restarts through it, so the script has to stay.

The desktop app carries the CLI as a second binary, `oleafly-cli`, next to its
own executable. Settings can link it into `~/.local/bin` as `oleafly`, or into
`/usr/local/bin` on a Mac where you can write to that folder. An AppImage gets
a copy instead of a link, because its files vanish when it quits.

The CLI does not bundle compilers. `doctor` lists the ones the project's
engine needs, and when one is missing it prints an install command for the
current platform. If you add an engine tool, give it a hint in
`install_hint` next to the others. A test fails when a tool has none.

`completions <shell>` prints a shell completion script and `man` prints a
roff manual page. Both are generated from the clap parser, so new flags show
up in them without anyone editing them by hand. Packagers can take them
straight from the built binary.

The interface is not stable before 1.0.0. Any release may add, rename or
remove JSON fields and change exit codes. `--help` says this too, since the
people who depend on the output are usually scripting against it.

### Checks before opening a PR

The pre-commit hook runs lightweight checks on the affected areas: staged diff
whitespace, Biome lint for staged frontend files, generated translation types
and English/Simplified Chinese catalogs when localization files change, and
`cargo fmt --all -- --check` when Rust files or configuration change. Deleted
catalogs and Rust files also trigger their checks. These tools read the working
files for the selected paths; partially staged files can therefore include
unstaged edits in their lint or format result.

Committing never starts a frontend or documentation build, Rust compilation,
Clippy, typechecking or a test suite, including after lockfile/toolchain changes.
Check the changed behavior explicitly before opening a PR. Select the relevant
tests and include affected callers when changing a shared crate. Report the
commands actually run and any unverified behavior.

Full checks are an explicit operation when the machine has capacity:

```bash
sh scripts/check-full.sh frontend         # lint, catalogs, typecheck/build, Vitest
sh scripts/check-full.sh rust             # format, workspace Clippy and tests
sh scripts/check-full.sh docs             # docsite build, requires its dependencies
sh scripts/check-full.sh all              # run those areas sequentially
```

Running the script without an area prints help and runs no checks. It uses one
Cargo compilation job and one Vitest worker; it does not remove the memory cost
of a full frontend build or a large Rust link. It is not installed as a pre-push
hook. The Rust path retains the existing Windows library/CLI test split. These
commands cover the earlier local hook gates; CI has additional platform and
integration checks. On machines with limited memory, run focused checks locally
and leave full builds and platform suites to GitHub Actions. The
[CI workflow](../.github/workflows/ci.yml) runs for code changes in pull requests
targeting `main` and for pushes to `main`. Use one integration PR targeting
`main` to validate a stack; PRs targeting intermediate branches do not run the
full matrix. Documentation-only changes still skip automatic CI. The workflow
uses standard GitHub-hosted runners, whose execution time is free for public
repositories; artifact and cache storage have separate allowances.

The same workflow runs the Workbench Python formatting, lint, type and portable
test gates on Linux and Windows. It installs the service's development and
fixture-building extras; private manuscript and real Office rendering acceptance
remain separate environment-bound procedures.

For an existing branch that has not received a new pull request event, dispatch
CI explicitly in your own fork:

```bash
gh workflow run ci.yml -R OWNER/Oleafly --ref YOUR_BRANCH
gh run list -R OWNER/Oleafly --workflow ci.yml --branch YOUR_BRANCH
```

Replace `OWNER` and `YOUR_BRANCH` with your fork owner and pushed branch. A
manual dispatch tests that branch's commit without coverage gates; a pull
request run tests GitHub's merge commit with its target branch and applies the
coverage gates. CI builds E2E applications for its tests; it does not publish a
release or replace the installed application. SonarQube Cloud analysis runs
only when the repository variables `SONAR_ORGANIZATION`
and `SONAR_PROJECT_KEY` are configured; an opted-in repository must also provide
the `SONAR_TOKEN` secret. Build, lint and test jobs run without those settings.

Other focused and integration checks remain available:

```bash
pnpm lint                                 # Biome lint over src/ and packages/
pnpm build                                # frontend typecheck and production bundle
pnpm test                                 # vitest across src/ and packages/
pnpm language-servers:test                # manifest, checksum, target, URL, and license policy
pnpm audit --prod --audit-level high      # registry-backed npm advisory check
cargo check --workspace                   # all Rust crates compile
cargo fmt --all -- --check                # Rust formatting
cargo clippy --workspace --all-targets -- -D warnings  # Rust lints, as CI runs them
cargo test -p oleafly-core -p oleafly-cli --all-targets  # shared core and CLI
cargo deny --workspace --all-features --config src-tauri/deny.toml check  # Rust advisories, licenses, and sources
```

The two audit commands require registry/network access. CI records their
results when its workflow runs. An offline local run cannot certify that the
dependency graph is advisory-free. The workspace patches Harper 2.10.0 to use
zip 9 and replaces Chrono with Jiff in server mail timestamps and the Linux
trash adapter. The retained upstream versions keep spelling rules and trash
behavior stable; their source pins, licenses and downstream changes are recorded
in [`vendor/harper-core/README.oleafly.md`](../vendor/harper-core/README.oleafly.md)
and [`vendor/trash/README.oleafly.md`](../vendor/trash/README.oleafly.md).
`node --test scripts/local-checks.node-tests.mjs`
verifies local check selection and failure propagation with stubbed tools and
temporary Git repositories; it starts no real build or test suite.

CI also runs `pnpm test:coverage`, which fails if frontend coverage drops below
the thresholds in `vitest.config.ts` (98% of lines, 92% of branches, 96% of
functions and statements). New code needs tests that keep it there. SonarCloud
counts the same files: `src/` and `packages/`, without tests, `tests/` folders,
the `src/main.tsx` bootstrap and the e2e-only probes.
When a frontend or Rust coverage report was generated, CI uploads it even if
the preceding test or coverage gate failed, retaining it for one day. A failed
gate still fails the job; the report lets contributors locate the uncovered code.
The frontend test/coverage job runs independently of the frontend build job.
Browser and native E2E jobs depend on the build, so a coverage failure remains
visible without suppressing integration results. The packaged Tinymist
diagnostics smoke runs as a separate gate, so Rust tests and native E2E can
report their own results even if it fails. SonarCloud waits for the coverage
job and the Rust job before downloading their reports.

The browser-harness and native desktop E2E jobs share the
[`workbench-runtime` action](../.github/actions/workbench-runtime/action.yml).
It installs Python 3.12 and the Workbench environment at
`services/research-workbench/.venv`, then passes its absolute interpreter path
to the packaged application. It installs LibreOffice for each runner platform
and passes the executable path for DOCX save/check/PDF scenarios. Browser
harness checks use synthetic documents, real Workbench HTTP and the production
React editor with scripted Tauri commands. The native jobs run those business
operations through the packaged app.
Private-manuscript and real-model acceptance remain opt-in and are not enabled
by this job.
The frontend test job separately runs `pnpm exec vitest run --config e2e/vitest.config.ts`
for the retained Word acceptance helpers, including the independent XML oracle
and the live-provider relay's fixed forwarding route. The node-address regression
uses the Python 3.12 Workbench runtime (`pnpm workbench:setup` locally) to retain
a real format snapshot and read its addresses through loopback HTTP. These checks
use synthetic inputs; they do not launch an app or call a model.

### The Rust toolchain pin

`rust-toolchain.toml` names one Rust version. rustup applies it to every plain
`cargo` call in the repo, so local checks, CI, the e2e builds and releases use
the same toolchain, including the pre-commit formatter. Before the pin,
CI floated on the latest stable while local machines stayed wherever they
were, and a commit could pass clippy locally and then fail it on CI with no
code change behind the break.

To move to a newer Rust:

1. Change `channel` in `rust-toolchain.toml` to an exact version, for example
   `1.99.0`. CI rejects `stable` and version ranges on purpose.
2. Run `cargo fmt --all -- --check`,
   `cargo clippy --workspace --all-targets -- -D warnings`, and
   `cargo test --workspace --all-targets`. rustup downloads the new version on
   the first call.
3. Fix what the newer clippy reports in the same pull request, so the bump
   lands green.

The minimum Rust versions are separate promises. The shared crates
(`oleafly-core`, `oleafly-secrets`, `oleafly-doctools`, `oleafly-synctex`,
`oleafly-synctex-wasm`, `oleafly-sandbox`, `oleafly-forge`) and the agent
crate `oleafly-agent` build on Rust 1.87.
`oleafly-preflight` needs 1.88 because it reads PDFs with lopdf 0.42, which uses
let chains (it declares 1.85, which is too low). `oleafly-acp` needs 1.88 for
the official Agent Client Protocol crates. `oleafly-downloads` needs 1.88 for
zip 9, the first zip release with the fixes for its 2026 advisories.
`oleafly-lint` builds on 1.88 without its
`proofread` feature.
`oleafly-online` needs 1.89 for the `aes` crate that decrypts copied browser
cookies, and `oleaflyc` needs 1.89 because it links the collaboration client.
`oleafly-history` and `oleafly-research` also need 1.89 for rusqlite 0.41,
which bundles SQLite 3.54 or newer to fix the crafted-WAL memory disclosure
([RUSTSEC-2026-0459](https://rustsec.org/advisories/RUSTSEC-2026-0459)).
CI checks each group with explicit `cargo +1.87.0`, `cargo +1.88.0` and
`cargo +1.89.0` runs, which take priority over the pin.

Spelling and grammar in `oleafly lint` use harper-core behind the CLI's
`proofread` feature, which release builds and the app turn on. harper-core's
dependencies need Rust 1.90, so those builds do too. After changing a preflight
rule, a linter or a prose mask, regenerate the CLI golden files with
`OLEAFLY_WRITE_GOLDENS=1 pnpm vitest run src/lib/cli-goldens`.

For user-facing changes, also run the end-to-end suite (real app and real
compiles, see [e2e/README.md](../e2e/README.md)):

```bash
pnpm test:e2e:app                         # builds + launches the app, runs Playwright, tears down
```

## How a compile works

1. The frontend loads the backend `project_engine` descriptor and its capability flags, then calls `compileProject(projectId, mainDoc, offline)` through Tauri IPC.
2. `oleafly-core` validates the workspace, resolves the source inside the project root, and prepares the isolated build directory.
3. The desktop adapter dispatches through `DocumentEngine`. UI code must not infer engine behavior from a filename. The `oleafly` adapter invokes its native compiler runner through the same shared workspace policy.
4. The desktop LaTeX adapter writes `_oleafly_entry.tex` and invokes Tectonic with `--synctex --keep-logs --print` and, when requested, `--only-cached`. The CLI invokes the selected source directly and normalizes its PDF output to `_oleafly_entry.pdf`.
5. Typst invokes the pinned Typst CLI directly against the selected `.typ` main document with short diagnostics and an explicit PDF output path.
6. Markdown invokes Pandoc directly against `.md`/`.markdown`, with an explicit
   output path and `--pdf-engine=<absolute bundled Tectonic path>`. Pandoc's
   manual explicitly supports a full PDF-engine path. Do not replace this with
   an implicit system `pdflatex`, since packaged Oleafly must not depend on an
   undeclared TeX installation. The process runs with the project root as its
   working directory so relative images, bibliography files, and CSL files work
   for both root and nested main documents.

Tauri's [sidecar documentation](https://v2.tauri.app/develop/sidecar/) defines
`bundle.externalBin` inputs with target-triple suffixes and exposes the packaged
sidecar under its unsuffixed name at runtime. Oleafly resolves both Pandoc and
Tectonic beside the application executable, matching Tauri's desktop bundle
layout. Unit tests cover macOS app-bundle and Cargo debug/release candidates,
while the release workflow checks every staged sidecar on every target.

Tectonic 0.17.0 release archives are checksum-pinned from the official GitHub
Releases API `digest` fields. `scripts/fetch-tectonic.sh` verifies SHA256 before
extracting exactly the root `tectonic`/`tectonic.exe` regular-file member. The
same script is used by CI and every release target, including Windows.

Pandoc 3.9.0.2 follows the same policy. `scripts/fetch-pandoc.sh` verifies the
release archive before extracting only the expected executable. The app still
recognizes a compatible system or previously managed Pandoc as a development
fallback, but release builds use the bundled copy and do not download a runtime
when a conversion starts.

TexLab 5.26.0 and Tinymist 0.15.8 have a separate machine-readable manifest,
secure Node fetcher, and distribution policy. Neither language server is a
Tauri `externalBin`. TexLab resolves from its consent-gated, checksum-pinned
app-local-data installation. Tinymist's target-specific upstream archive is a
Tauri resource. Rust verifies and extracts it atomically into the same
versioned app-local-data layout on first use. Keeping the archive immutable is
important because macOS and Windows signing may modify executable bytes. See
[Language-server toolchain](language-server-toolchain.md) for the target
matrix, integrity checks, CLI modes, and license obligations.
7. All engines stream normalized log/error events. Rust returns compile metadata through JSON IPC. The PDF itself is fetched separately as raw binary IPC rather than embedded as base64 in the result.
8. The frontend renders PDF bytes with pdf.js and publishes normalized diagnostics to CodeMirror.

Engine descriptors define project compilation policy, source preflight,
features, and exports. The frontend waits for the files-store descriptor
before exposing project operations. Editor insertions instead use
`formattingProfileForPath`: a Markdown tab in a LaTeX project takes Markdown
markup without changing the project compiler. See the
[document engine matrix](document-engines.md) and the
[editing surfaces](Editor.md#editing-surfaces).

Typst reports `supports_synctex=true` and `supports_offline=true`, so source
and PDF sync (through Tinymist) and the offline compiler toggle work for Typst
projects. It reports `supports_isolated_compile=false`: its figure tools render
CeTZ or fletcher as Typst snippets instead of compiling an isolated LaTeX
document. Gate new project-level operations on backend capabilities. Keep
file-local syntax in the editor profile.

## Where state lives

Oleafly stores app-managed state beneath the user's `~/.oleafly/` directory.
The application keeps preferences separate from owner-only encrypted
credentials. Do not copy, publish, or commit files from this directory. The
directory also contains project folders (each with its own `.git` repository)
and the application log. Exact credential filenames and key material are
intentionally omitted from public documentation.

## Key extension points

- Add an AI provider → `crates/oleafly-agent/src/provider.rs` (`CATALOG` + `wire_for`), and mirror the display entry in `packages/ai-core/src/providers.ts` (`PROVIDERS`). OpenAI-compatible providers just need a `base_url`, since routing collapses to four wire formats.
- Add a Tauri command → declare in `src-tauri/src/*.rs`, register in `src-tauri/src/lib.rs`, wrap in `src/lib/tauri.ts`.
- Add a document engine → implement `DocumentEngine` in `src-tauri/src/document_engine.rs`, expose truthful capabilities, add a checksum-pinned sidecar fetch/smoke path, then consume the descriptor in UI controls.
- Add a project template → drop a folder with a `template.json` manifest into `src-tauri/resources/templates/` (its `engine` field selects LaTeX, Typst, or Markdown).
- Add a Tools gallery entry → register the destination and slash aliases in `src/lib/tool-catalog.ts`, add its localized name, description, and tags in `src/i18n/locales/en/researchTools.json`, then update the catalog and gallery tests.
- Add a tool for the AI → `packages/ai-tools/src/tools.ts`. App services it needs go through `AiToolsHost` (adapter in `src/lib/ai-tools.ts`).
- Add a rail tab / palette or omnibar command / AI toolset → register it in `src/contributions/` (see [Architecture](architecture.md#extension-model)).

## Git hosting internals

Sign-in and every Git hosting API call run in Rust (`src-tauri/src/forge/` and `crates/oleafly-forge/`). The OAuth endpoints aren't CORS-enabled, and tokens never reach the webview. Git gets a token only through environment variables read by a credential helper scoped to that account's server address.

## Live collaboration load tests

The crowd tests in `crates/oleafly-collab/tests/crowd` run scripted typists
against a real Oleafly Server. `ten_people_typing_at_once_end_with_identical_documents`
runs with the normal test suite. The `stress_` tests are ignored by default and
need a release build:

```bash
cargo test --release -p oleafly-collab --test crowd -- --ignored --nocapture stress_
```

### The soak test

`soak_twenty_people_over_fifty_files` starts the server binary as its own
process, so its memory and CPU are measured apart from the clients. Twenty
scripted people type into a project of 50 files. Four of them reach the server
through a proxy that refuses WebSockets, so they stay on the long-poll fallback
for the whole run. Every two minutes one person loses the network for a few
seconds, and every minute someone adds a 64 KB figure.

It prints a progress line every minute. The summary at the end has:

- how long an edit takes to reach the others over a socket and over long-poll
  (p50, p95 and p99, counted while both people are online),
- how long the server takes to acknowledge an edit,
- reconnects, and how long people took to come back after a cut,
- the server's memory and CPU,
- how fast the database, snapshots and files grow,
- whether every copy of the project ended identical.

Build the server first. The test looks for `oleafly-server` next to its own
build output, so use the same profile and target folder:

```bash
cargo build --release -p oleafly-server
CROWD_SOAK_MINUTES=10 cargo test --release -p oleafly-collab --test crowd soak -- --ignored --nocapture
```

Every setting is optional:

| Variable | Default | What it does |
| --- | --- | --- |
| `CROWD_SOAK_MINUTES` | `10` | How long people type. Decimals work. |
| `CROWD_SOAK_PEOPLE` | `20` | People in the project, the owner included. |
| `CROWD_SOAK_FILES` | `50` | Text files in the project. |
| `CROWD_SOAK_LONG_POLL` | `4` | People behind the proxy that refuses WebSockets. |
| `CROWD_SOAK_PAUSE_MS` | `150,900` | Shortest and longest pause between keystrokes. |
| `CROWD_SOAK_REPORT_SECONDS` | `60` | Time between progress lines. |
| `CROWD_SOAK_CUT_SECONDS` | `120` | Time between network cuts. `0` turns cuts off. |
| `CROWD_SOAK_CUT_FOR_MS` | `3000,12000` | Shortest and longest cut. |
| `CROWD_SOAK_FIGURE_SECONDS` | `60` | Time between added figures. `0` turns figures off. |
| `CROWD_SOAK_FIGURE_KB` | `64` | Size of each figure. |
| `CROWD_SOAK_MAX_CHARS` | `30000` | A file longer than this gets deletes instead of inserts, so documents stop growing. |
| `CROWD_SOAK_DATA` | a temporary folder | Keeps the server's data folder and `server.log` here. |
| `CROWD_SERVER_BIN` | next to the test | Path to another server binary. |
| `CROWD_SEED` | fixed | Seed for the typists. |

### Running the 30-day soak

A month-long run needs a machine that stays awake and a slower pace, so the
documents and the update log grow at the rate of real writing rather than the
burst rate of the short run. On macOS:

```bash
cargo build --release -p oleafly-server
mkdir -p "$HOME/oleafly-soak"
CROWD_SOAK_MINUTES=43200 \
CROWD_SOAK_PAUSE_MS=1500,9000 \
CROWD_SOAK_REPORT_SECONDS=900 \
CROWD_SOAK_CUT_SECONDS=1800 \
CROWD_SOAK_FIGURE_SECONDS=1800 \
CROWD_SOAK_DATA="$HOME/oleafly-soak/data" \
caffeinate -dimsu cargo test --release -p oleafly-collab --test crowd soak -- --ignored --nocapture \
  > "$HOME/oleafly-soak/soak.log" 2>&1 &
```

On Linux, leave out `caffeinate -dimsu` and start it with `nohup` or inside
tmux.

Read `soak.log` once a day:

- The server's RSS should level off after the first hour. A trend that keeps
  rising is a leak.
- The database should level off too. Every 1,000 changes a client asks the
  server to build a snapshot, and the server builds it itself from the
  previous one. It keeps at least the last 2,000 updates, so the update log
  stays a few thousand rows long. The blob store holds a few snapshots per
  project under `blobs/snapshots/` (or the bucket's `snapshots/` prefix).
- Files grow by the figures added and nothing else.
- p95 and p99 should stay where they were on the first day.
- Reconnects should match the number of network cuts, and the problems count
  should stay at 0.

When the run ends, the summary and the test result are at the end of the log.
If it fails, read `server.log` in the data folder.

The test process holds every person's copy of the project, so its own memory
grows with the documents. `CROWD_SOAK_MAX_CHARS` keeps that bounded.

## Coding style

Local delegated development follows one controller, independent responsibility
chats and bounded subagents. Give each assignment its goal, necessary inputs,
owned files, acceptance criteria and prohibited actions. Keep concurrent writes
disjoint and stay within the execution platform's available slots. Personal
model and endpoint preferences belong to the current user's Codex instructions;
apply the latest explicit request rather than duplicating those settings here.
Development delegation does not change the application's model catalog or the
user's task runtime defaults.

- TypeScript: follow what's already there. No comments unless asked. Respect `noUnusedLocals`/`noUnusedParameters`.
- Rust: idiomatic, small commands, friendly error strings.
- UI: Tailwind v4 + Geist tokens. Reuse the `Button`/`Tooltip`/`Select` primitives.
- User-facing copy: prefer short sentences. Do not use em dashes or semicolons
  in labels, status text, errors, accessibility text, tool descriptions, or AI
  prompts. Syntax examples and source-language snippets are exempt.

## Releasing

Packaging targets macOS Apple Silicon, macOS Intel, Windows x64, Linux x64, and
Linux ARM64. The Intel Mac build is cross-compiled on the Apple Silicon runner,
and Rosetta runs its x86_64 sidecars for the smoke tests.
Each target gets matching Tectonic, Biber, Pandoc, Typst, and language-server
resources that are fetched and smoke-tested in CI. Linux ARM64 gets a stub in
place of Biber, because upstream publishes no 2.17 build for it. A tag produces
a complete draft. Publishing is a separate manual workflow run, and it refuses
to publish unless every platform's artifacts are present. See
[Auto-updates](updates.md) for required secrets, signing, and publication.

### Releasing Oleafly Server

Server releases have their own tags, `server-v<version>`, and their own
workflow, `.github/workflows/release-server.yml`. The installer and
`https://oleafly.com/server/install.sh` download releases from
[Oleafly/oleafly-server](https://github.com/Oleafly/oleafly-server), not from
this repository, so a release reaches people only once it is copied there.

Once, before the first release, add the `OLEAFLY_SERVER_SYNC_TOKEN` secret to
this repository under **Settings › Secrets and variables › Actions**. Make it a
fine-grained personal access token owned by the Oleafly organization, with
access to Oleafly/oleafly-server only and the Actions permission set to read
and write. Without it, publishing a release fails at the copy, and the
installer keeps offering the previous release.

Do the steps in this order:

1. Set `version` in `crates/oleafly-server/Cargo.toml` and merge. Push the tag
   on the merge commit, such as
   `git tag server-v0.1.0 <merge commit> && git push origin server-v0.1.0`.
   The workflow refuses a tag that doesn't match the crate.
2. Wait for **Release server**. It pushes
   `ghcr.io/oleafly/oleafly-server:<version>`, checks that anyone can pull it,
   and creates a draft release here with the installer files.
3. On the first release, the **Draft release** job stops with "can't be pulled
   without signing in", because new packages on GitHub's registry start
   private. Make the `oleafly-server` package public in the organization's
   package settings, re-run the job, and check with
   `docker logout ghcr.io && docker pull ghcr.io/oleafly/oleafly-server:<version>`.
4. Try the draft on a fresh Linux machine with a domain pointing at it:

   ```sh
   gh release download server-v0.1.0 --repo Oleafly/Oleafly --dir rel
   sudo OLEAFLY_RELEASE_URL="file://$PWD/rel" sh rel/install.sh
   ```

5. Publish the draft with **Set as the latest release** unticked, or run
   `gh release edit server-v<version> --repo Oleafly/Oleafly --draft=false --latest=false`.
   Desktop and server releases share this repository. The desktop app's
   updater and the download links read its latest release, so the latest
   release has to stay a desktop one with `latest.json`. If the label lands on
   the server release anyway, the workflow moves it back to the newest desktop
   release.
   The workflow then moves the image's minor tag, such as
   `:0.1`, and `:latest`, which Coolify, Render and Railway follow. It also
   starts `sync-release.yml` in Oleafly/oleafly-server, which copies the
   release there, and waits until the copy answers. That needs the
   `OLEAFLY_SERVER_SYNC_TOKEN` secret: a fine-grained token with read and write
   access to Actions on Oleafly/oleafly-server and nothing else.
6. On the first release only, point the website at it. Until then,
   `https://oleafly.com/server/install.sh` serves a placeholder that says
   where the release will appear and exits 1, and two pages say the release
   is on its way. In Oleafly/oleafly-web, delete `public/server/install.sh`,
   remove the `# ` in front of the `/server/install.sh` line in
   `public/_redirects`, delete the "The first release is on its way" note in
   `src/content/docs/docs/collaboration/server.mdx`, and set
   `firstServerReleasePublished` to `true` in
   `src/lib/__tests__/server-install.test.ts`, which checks all of it. In
   Oleafly/oleafly-server, delete the "first release is on its way" line in
   `README.md`.
7. When the copy has passed, and on the first release the website is
   deployed, check that
   `curl -fsSL https://oleafly.com/server/install.sh | grep '^installer_version='`
   prints the new version. Then run the one-command install on a fresh machine.

If the copy fails, run it by hand with
`gh workflow run sync-release.yml --repo Oleafly/oleafly-server -f tag=server-v0.1.0`.
Oleafly/oleafly-server also copies new releases once a day, but GitHub turns
that schedule off after 60 days without activity in the repository, so don't
count on it.

Pull requests that change the server or `deploy/server` also run
`deploy/server/tests/e2e.sh` against the amd64 image the job built. It starts a
privileged ubuntu:24.04 container that installs Docker with Docker's script,
then installs, updates and uninstalls the server with the real installer, with
the release served from a local registry. Caddy uses its own test certificate
authority, so nothing reaches Let's Encrypt. To run it yourself, use a Linux
x86-64 machine with Docker that can start privileged containers:
`sh deploy/server/tests/e2e.sh oleafly-server:ci-amd64`.
