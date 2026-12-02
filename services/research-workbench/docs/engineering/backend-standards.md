# Backend engineering standards

This document is the implementation standard for the Python backend under
`src/research_file_workbench/`. It complements the frozen product requirements and the
module map in `layout-and-naming.md`. It describes the current architecture, not a future
capability list.

## Package boundaries

The backend is split by data ownership and failure semantics:

| Package | Owns | May depend on |
|---|---|---|
| `common` | Hashes, strict JSON, paths, fingerprints and media inspection | `common` and the standard library |
| `phase0` | Contract checks, fixtures, environment and acceptance reports | `common`, `phase0` |
| `docx` | Immutable OOXML observations, query selection and read receipts | `common`, `docx` |
| `projects` | Project SQLite state, source baselines, evidence and saved reads | `common`, `docx`, `projects` |
| `journals` | Retained rule worlds, deterministic analysis and geometry checks | `common`, `docx`, `journals` |
| `workbench` | Composition, local HTTP and the browser UI | `common`, `docx`, `projects`, `journals`, `workbench` |

The dependency direction is one-way. `common` never imports a domain package. Domain SQL
helpers accept an existing transaction connection and never commit independently. The HTTP,
CLI, MCP and desktop layers are adapters; they do not introduce a second source of truth.

The local HTTP implementation has three distinct layers: `server.py` owns the listening socket,
startup asset snapshot and public compatibility exports; `request_handler.py` owns request
lifecycle, session/origin refusal and POST framing; `get_routes.py` owns GET route dispatch;
`http_boundary.py` owns reusable wire-field, upload, query and response encoding rules. Journal
storage follows the same split: `store.py` owns the connection/schema/transaction facade, while
`store_records.py`, `store_worlds.py`, `store_bindings.py` and `store_checks.py` execute focused
SQL operations on the caller-owned connection.

## Boundary and core rules

Validate CLI arguments, HTTP JSON, SQLite payloads and captured file bytes at their boundaries
before they reach core logic. Report unknown fields, duplicate JSON keys, invalid paths and
unsupported versions as errors.

The browser and operator CLI share `WorkbenchService` operations. Oleafly exposes selected
operations over MCP by calling the same service through local HTTP. The operator confirms
author decisions and registers independent render evidence. See [Oleafly MCP](../../../../docs/mcp.md).

Core functions receive typed values and return a real result or raise a domain-specific error.
Top-level adapters translate that error into a nonzero CLI exit, an HTTP status or a failed
startup.

Use `dataclass` for immutable internal observations and validated request values, `TypedDict`
for stable JSON shapes, and Pydantic only at a genuinely complex external boundary. Do not
let an unbounded `Any` or a raw untyped `dict` cross package boundaries.

## Persistence and evidence

`ProjectStore` and `WorldStore` own connection and transaction lifetimes. A write operation
must define its idempotency key, compare-and-swap guard, retained bytes, method dependencies
and recovery record before it is implemented. A dependent write rechecks the source baseline
and relevant binding while holding the transaction boundary.

Persisted facts and derived presentation stay separate:

- source bytes, hashes, object observations, world versions and original verdicts are retained;
- validity, staleness, update availability and dispositions are derived from retained facts;
- a read receipt records exactly what was delivered, while a catalog response records no read;
- historical responses are replayed as saved bytes and never execute an old method;
- independent annotations remain independent inputs and are never generated from parser output.

Changing parsing, mapping, query, analysis or validation meaning requires a method version
change. Historical bytes remain unchanged. A compatibility alias or selectable legacy engine
is not a substitute for a versioned boundary.

## File and process safety

Author workspaces are read-only inputs. Product code captures bytes into application-owned
storage and writes generated reports only under `reports/` or `var/`. Every path operation checks
the declared root and reparse-point chain before access. These checks are an application boundary,
not an operating-system sandbox against a hostile concurrent process.

Oleafly owns the Python process lifecycle. The Python service owns HTTP and library state. The
service advertises a dynamically bound IPv4 loopback address after its library and static assets
validate. Desktop supervision controls its child process. The CLI can attach to a verified
independent service for its selected library. See [Workbench setup](development-guide.md#oleafly-application-and-mcp-connection).

## Tests and acceptance

Every observable change gets a focused regression for its success path and its refusal or
integrity path. Tests use temporary application libraries and controlled author copies; they do
not launch Office, rewrite reviewed annotations or mutate author workspaces.

The minimum backend gate is Ruff formatting, Ruff lint, strict mypy and the Python suite in the
project virtual environment. JavaScript syntax and Rust checks are separate desktop gates.
An environment failure must be reported separately from a product test failure. Passing these
automated checks does not satisfy the outstanding independent S1/IJAM object and page evidence
review documented in `docs/s1-progress.md`.
