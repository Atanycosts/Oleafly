# Document engines

Oleafly loads one backend-owned engine descriptor when a project opens. Project
features such as preflight, compile options, diagrams, source and PDF sync, and
conversion exports use its capabilities. Until the descriptor loads, the app
does not guess those capabilities from a filename. Editing syntax follows the
active file, so a Markdown note inside a LaTeX project still takes Markdown
markup in the [shared editing toolbar](Editor.md#editing-surfaces).

There are five engines: LaTeX through Tectonic or latexmk, Typst, Markdown through Pandoc, and Quarto and Calepin for documents that run code. The table below covers the first three. [Quarto and Calepin](#quarto-and-calepin) has a table of its own.

DOCX uses conversion import/export, retained Workbench manuscript analysis and an embedded
working-copy editor opened from the file tree or **Journal checks → Edit DOCX working copy**. The editor provides
live pages, manual editing, one streamed paragraph suggestion, protected ordinary-text range edits,
bounded semantic reads with continuations, undo/redo and actual DOCX export.
Saving creates a retained Workbench baseline, and journal checks run against that saved version.
Word shares the writing workspace and toolbar, not the source compiler interface. See the
[session contract](agent/architecture.md#docx-实时工作表面),
[component choice](agent/reuse.md#docx-编辑与实时工作机制) and
[verified scope](agent/status.md#docx-任务活动与保存归属2026-11-12).
Saved-version PDF rendering is now connected through the Journal checks sidebar: after a baseline
is saved, Oleafly can discover or explicitly select a local LibreOffice `soffice`, convert the
retained bytes headlessly, register a derived PDF bundle and open that exact bundle in the PDF
viewer. The panel marks the preview against its baseline and keeps the previous record visible
while a newer conversion is running or fails. Unsaved bytes have an application-private recovery
checkpoint with explicit restore, download and discard. Single tasks and task groups can be bound
before execution to read the live session, capture a target and retain a proposed replacement;
user decisions and exact saved versions link back to the original task execution. Task tools can
read and apply supported document formatting, save a baseline and check it through the same
active document session. External Word/WPS automatic synchronization is not implemented.
WPS remains an optional external editor/render source. Neither the embedded editor nor retained WPS process evidence establishes general Word
layout fidelity. Real English and Chinese manuscript runs preserved package structure through
the controlled edit/save/reopen path, but substitute fonts, fixed measurement warnings and an
independent LibreOffice first-page two-column difference leave visual fidelity unproven.
Packaged substitute fonts may paginate differently.

DOCX UI localization currently maintains new product keys in Chinese and English. Complete
coverage and validation for other application languages are outside this round's product scope;
those locales fall back to English and are not pending DOCX deliverables. Oleafly supplies
the editing toolbar and document actions in Chinese and English. The verified
DOCX browser flow and packaged native recovery acceptance ran on macOS. Their exact inputs and
boundaries are recorded in the verified scope above. Windows native validation is outside this
round's scope.

| Capability | LaTeX / Tectonic | Typst | Markdown / Pandoc |
|---|---|---|---|
| Main source | `.tex`, `.ltx`, `.latex` | `.typ` | `.md`, `.markdown` |
| PDF compile and shared PDF preflight | Yes | Yes | Yes |
| Source preflight | LaTeX rules | Typst rules | Not yet, labelled unavailable |
| Formatting profile | LaTeX | Typst | Pandoc Markdown |
| Project index and citations | Yes | Yes | Yes |
| Source and PDF sync | Yes, through SyncTeX | Yes, on Typst 0.13 and later (Tinymist 0.13.30 or later) | No |
| Offline compiler mode | Yes | Yes, with cached or vendored packages only | No separate mode |
| AI figure tools | TikZ, compiled in isolation | CeTZ or fletcher, rendered as a Typst snippet | No |
| Conversion exports | DOCX, HTML, Markdown, text, Typst, plus PPTX/EPUB where relevant | LaTeX, DOCX, HTML, Markdown, text, EPUB | DOCX, HTML, text, Typst, LaTeX, PPTX, EPUB |
| Bundled blank template | Yes | Yes | Yes |

Typst projects get their own source rules, checked against the project's Typst version: unresolved references and citations, missing alt text, document metadata, missing images, privacy, and blind review. Markdown source checks are not simulated with LaTeX regular expressions. Compile-log and PDF checks remain shared when the engine provides those inputs. LaTeX projects also receive source-level submission, reference, accessibility, privacy, and ATS checks.

Preflight reports coverage separately for compile, submission, ATS,
accessibility, references, and privacy. A check is `not_run` when its required
input is missing, `partial` when source checks ran without a current PDF, and
`unsupported` when the active engine does not provide the needed source facts.
These states never appear as a verified 100% result.

The New Project gallery includes engine-tagged templates and an engine filter. All project types use transactional creation: if template copy, engine validation, asset staging, or metadata writing fails, the partial project directory is removed.

## Quarto and Calepin

Quarto and Calepin compile documents that contain code. You install the tool
yourself or let Oleafly download it. The code runs in your own R, Python or
Julia, which Oleafly never installs.

| Capability | Quarto | Calepin |
|---|---|---|
| Main source | `.qmd`, `.Rmd` | `.typ` that imports `/.calepin/calepin.typ` |
| Output | The first format the document declares that Oleafly can show: PDF for `pdf`, `typst` and `beamer`, HTML for `html`, `revealjs` and `dashboard`, extension formats such as `acm-pdf` included. Other formats, such as `docx`, are skipped. With none of these, HTML | PDF |
| Code runs | Only after "Allow code in this project" | Same |
| With code off | Renders with `--no-execute`: chunks show their code, no output. A project with filters, shortcodes, `_extensions`, render scripts or inline R code doesn't compile until code is allowed | Shows the results Calepin stored on its last run, through plain Typst. With none stored, compile asks for code to be allowed |
| Formatting profile | Pandoc Markdown | Typst |
| Source preflight | Not available | Not available |
| Project index and citations | Yes | Yes |
| Source and PDF sync | No | No |
| Conversion exports | DOCX and HTML, rendered by Quarto | HTML, rendered by Calepin |
| Bundled templates | Quarto article (PDF through Typst), Quarto slides (reveal.js) | Calepin report |

A `.typ` document switches between the Typst and Calepin engines from the
compile menu. An opened folder whose main `.typ` file imports the Calepin
runtime opens on Calepin. Both engines need a trusted folder.

HTML output stays in the build folder and renders inside the preview pane.
Local HTML files and task HTML results also open in the central workspace.
The snapshot retains the entry and statically referenced local CSS, JavaScript,
images, fonts and other supported resources. The sandbox allows page scripts
without access to the application origin, external network resources or native
commands. Selected text can receive versioned feedback. **Open in browser**
remains an optional action for compiled output. PDF output goes where the other engines
write theirs, so the viewer, export and the shared project PDF need nothing
new.
