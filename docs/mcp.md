# MCP server

Connect your MCP (Model Context Protocol) client to `oleafly mcp`. It gives the
client project tools such as reading, search and compilation. When it bridges to
the running desktop app, it also uses the app's editing tools and approval
prompts. The client brings its own model and API credentials.

Oleafly can also be the client. Settings → AI Assistant → MCP lists the MCP servers the assistant can use. Add one by hand, bring in the ones you already use with **Import from other tools**, or search the official MCP registry with **Browse registry**. alphaXiv connects from Settings → Integrations with an API key, and the assistant asks you before each alphaXiv call.

## Connect your client

Install the `oleafly` command from **Settings → General → Terminal command**.
In a project, `oleafly mcp` uses the project's folder. Its default bridge mode
uses the desktop app when that app has the same project open and its MCP server
enabled. To connect to whichever project is open in the app, use
`oleafly mcp --bridge always`. The [CLI reference](cli.md#oleafly-mcp) covers the
other bridge modes.

Use the full path to `oleafly` in your client's configuration if it has a
different `PATH` from your terminal. `oleafly mcp config --client CLIENT`
prints a snippet for supported clients.

### Claude Code

```bash
claude mcp add --transport stdio oleafly -- oleafly mcp
```

### Claude Desktop

Open the `oleafly.mcpb` extension from an Oleafly release, or add this entry to
`claude_desktop_config.json`. Enable the [desktop MCP server](#desktop-http-bridge)
and open the project before connecting.

```json
{
  "mcpServers": {
    "oleafly": {
      "command": "/absolute/path/to/oleafly",
      "args": ["mcp", "--bridge", "always"]
    }
  }
}
```

### Cursor

Add this entry to `.cursor/mcp.json`.

```json
{
  "mcpServers": {
    "oleafly": {
      "command": "oleafly",
      "args": ["mcp"]
    }
  }
}
```

### Codex CLI

Add this entry to `~/.codex/config.toml`.

```toml
[mcp_servers.oleafly]
command = "oleafly"
args = ["mcp"]
tool_timeout_sec = 300
```

## Saved Word manuscripts

Choose the connection when configuring your client. `oleafly mcp --library-root PATH`
serves saved versions from that library with or without the desktop. `oleafly mcp --bridge always`
connects to the running desktop for its project tools, live Word sessions, and approvals.
Each connection keeps its selected mode while it is open.

For a direct library connection, use an Oleafly build that can launch the
Workbench engine and start the service for the library you intend to expose.

```bash
oleafly workbench start --library-root /absolute/path/to/journal-library
oleafly workbench status --library-root /absolute/path/to/journal-library
```

Configure the client with the same library path. For example, a Codex entry for
reading, viewing saved check results and exporting retained files can use
`--read-only`.

```toml
[mcp_servers.oleafly]
command = "/absolute/path/to/oleafly"
args = ["mcp", "--library-root", "/absolute/path/to/journal-library", "--read-only"]
tool_timeout_sec = 300
```

Add `--workbench-project <id>` to restrict the connection to one Workbench
manuscript. Omit `--read-only` only when you want the local client to submit a
new saved version or run and retain a check. This connection serves the named
library directly and takes its scope from the client arguments. Use
`oleafly workbench stop` with the same `--library-root` when done. After a
Workbench restart, new requests use the verified instance for the same library.
For a submission interrupted before its reply arrived, confirm the saved version
or explicitly retry with the same `request_id` and payload. See the
[Workbench setup and platform guidance](../services/research-workbench/docs/engineering/development-guide.md#oleafly-application-and-mcp-connection).

Replace any existing `rfw-workbench-mcp` client command with this `oleafly mcp`
configuration. Restart the client to discover the saved-DOCX tools. The
Workbench library retains existing baselines, checks and read receipts. Use
Workbench's browser or operator commands for journal world administration and
`rfw-project response` to recover an older object read by its receipt ID.

Start with `list_docx_manuscripts` to find the Workbench manuscript ID.
`read_saved_docx` returns the baseline's catalog and evidence. Use
`export_saved_docx` for retained DOCX bytes or a PDF already rendered from that
baseline. Other saved tools list versions, read or run checks, and submit a
new baseline. Edit live Word content and review format candidates in the
interactive Word workspace.

Desktop MCP scopes saved operations to the active project's linked Workbench
manuscripts. Mutating saved operations require desktop approval.

| Saved tool | Operation |
|---|---|
| `list_docx_manuscripts` | Find manuscripts in the configured scope |
| `read_saved_docx`, `list_docx_versions` | Read retained evidence and version history |
| `read_docx_check` | Read existing checks and their applicability |
| `run_docx_check` | Run and retain a check for the expected current version. Rules use the already selected rule version after a new save. Template mode requires matching retained format facts. |
| `submit_saved_docx` | Commit a complete DOCX with `expected_baseline_id` and `request_id`. Keep the request ID for exact retries. |
| `export_saved_docx` | Export a named saved version. PDF requires a retained render bundle for that version. |

The JSON request for a full DOCX submission can be up to 20 MiB, including
the Base64 text and other arguments.

Read export bytes from `structuredContent`. If it contains `content_base64`,
decode it as one complete file. For a larger file, decode `chunk_base64` and
request `next_offset` as `offset` for the same project, version, format, and
PDF render bundle. Append the decoded bytes in order until `next_offset` is
`null`, then verify `total_bytes` and `source_sha256` for DOCX or `sha256` for PDF.
Each reply carries up to 1 MiB of file bytes before Base64 encoding.

The desktop adds live session tools such as `read_docx_document`,
`replace_docx_text_range`, `write_docx_equation`, and `save_docx_document`.
Read the current session ID and revision first. Start a new request after
switching manuscripts or reconnecting a closed working copy. Review and apply
formatting candidates in the Word workspace. It keeps the open draft in place
when a new version appears. A conflicting save returns the Workbench 409
receipt in `structuredContent` so a client can identify the winning version.

## Desktop HTTP bridge

Enable **Settings → Integrations → Oleafly MCP** for a desktop connection.
The app listens on `127.0.0.1` while its process is running. It prefers port
`5323` and selects another free local port if needed. Settings shows the
active URL. To connect an HTTP client directly, copy that `/mcp` URL and send
the bearer token shown there in the `Authorization` header.

The `mcp.json` file next to your Oleafly data contains the same URL and token.
Oleafly writes it while the bridge is running (mode `0600` on Unix) and deletes
it on shutdown. Treat it like any other local secret.

## What the tools can do

The desktop bridge shares project tools with the in-app assistant. File reads,
listing, and search execute in Rust. File writes, replacement, creation,
renaming, and deletion use the renderer coordinator while a window is active so
dirty editor buffers cannot overwrite an external change. After the renderer
disconnects, writes, replacements, creates, and renames can execute natively
when the approval policy allows them. Deletion always requires a connected
window.

### Orientation

| Tool | What it does |
|---|---|
| `get_status` | Oleafly version, open project, its document engine (LaTeX, Typst or Markdown), main document, last compile status |
| `list_projects` | Projects in your library (id and name) |
| `open_project` | Open a project by id so other tools target it |
| `list_files` | Project file tree |
| `project_map` | Outline, labels, citations, macros, input graph, unresolved refs |
| `search_project` | Search text in the current project |

### Reading

| Tool | What it does |
|---|---|
| `read_file` | Read a project file |
| `get_log` | Last compile log |
| `get_pdf_text` | Text extracted from the compiled PDF |

### Editing

| Tool | What it does |
|---|---|
| `write_file` | Write or overwrite a file |
| `replace_in_file` | Find and replace within a file |
| `create_file` | Create a file or folder |
| `rename_file` | Rename or move a path |
| `delete_file` | Delete a file or folder |
| `set_main_doc` | Set the compile entry document |

### Compile and figures

| Tool | What it does |
|---|---|
| `compile` | Compile the project to PDF |
| `preview_figure` | Render a figure on its own and return a PNG image |
| `insert_figure` | Insert the last previewed figure into the document |
| `load_image` | Load an image from the project for figure work |

`preview_figure` and `insert_figure` work in LaTeX and Typst projects. A LaTeX figure is TikZ code that compiles in a small standalone document, and `insert_figure` wraps it in a `figure` environment. A Typst figure is Typst markup, such as a CeTZ canvas or a fletcher diagram, rendered with the project's Typst version. Packages from `@preview` load the same way they do in a normal Typst compile. `insert_figure` wraps the code in `#figure`, puts the label after it, and moves the figure's `#import` lines above it. In a Markdown project both tools return an error and change nothing. `load_image` works in every project.

### App

| Tool | What it does |
|---|---|
| `toggle_theme` | Toggle light / dark mode |

### Skills

| Tool | What it does |
|---|---|
| `list_skills` | List installed skills with id, name, description, phase, tier, and whether they are enabled |
| `load_skill` | Load one skill's full instructions, its folder path, and its file list |
| `read_skill_file` | Read a reference or script from a skill folder |

## Skills over MCP

An external agent connected over MCP gets the same three skill tools the
built-in assistant uses: `list_skills`, `load_skill`, and `read_skill_file`.
They work without opening a project first, so a client can call `list_skills`
right after connecting. Unlike the file-editing tools above, they also stay
available with no Oleafly renderer window connected. A client sees every valid
skill whatever its switch says in Settings: the `enabled` and `projectEnabled`
state governs which skills Oleafly's own assistant loads by itself, not what an
external client is allowed to read. See [Skills](Skills.md) for the skill
format and the bundled research pack.

Some agents read their skills straight from a local folder instead of calling
tools. For those, the other route is the "Share skills with other agents on
this computer" setting in Settings → AI Assistant → Skills. It symlinks every
valid Oleafly skill into that agent's own `skills/` subfolder (`~/.claude/skills`,
`~/.codex/skills`, `~/.agents/skills`, `~/.cursor/skills`, or
`~/.gemini/skills`, whichever of those already exist on this machine), so a
skill written once in Oleafly is available from disk with no MCP connection
involved. Turning the setting off removes the symlinks again.

## Desktop approvals and safety

The **approval policy** in Settings governs project file actions independently
of approvals in your MCP client.

- **Confirm every change** (default): every write, rename, and delete shows an approval card in Oleafly (with a red/green diff when content rewrites, a rendered image for figures). The card floats as "External agent request (MCP)".
- **Auto-approve edits, confirm deletes**: writes and renames apply immediately while an Oleafly window owns the renderer session. Deletes still show a card. **Always allow** on a card turns this on for the rest of the session.
- **Trust this connection**: project file changes can proceed without a prompt under this policy. Live Word writes, saved submissions and new Word checks still require desktop approval.
- **Read-only mode** (separate toggle) removes mutating tools from `tools/list` entirely, so an external app can read and compile but never modify files, whatever the policy.
- **Bearer token**: 256-bit random value stored in authenticated encrypted
  local storage under `~/.oleafly/`. `get_config` never sends the token to the
  webview. Only Settings connection info exposes it while the server is
  running.
- **Localhost only**: bind address is `127.0.0.1`. Requests with a browser `Origin` header are rejected, and `Host` must be loopback.
- **Project scope**: native file tools accept project-relative paths inside the open project's root. Saved Word tools accept Workbench manuscript IDs that are linked to that project.

### Why claude.ai in the browser cannot connect

A cloud chat service cannot reach `127.0.0.1` on your machine. Use **Claude Desktop** (or Claude Code, Cursor, etc.) instead. Do not tunnel the MCP port to the public internet: that would let anyone with the URL edit and delete your local project files.

## Troubleshooting

| Symptom | What to try |
|---|---|
| Empty tool list right after launch | The app registers tools a moment after startup. Retry `tools/list`. |
| Port changed from `5323` | The preferred port was unavailable, so Oleafly selected a free one. Copy the live URL from Settings. |
| HTTP 401 | Token mismatch (e.g. after Regenerate). Copy the new token into the client. |
| HTTP 403 | Client sent an `Origin` header or a non-loopback `Host`. Use a native MCP client, not a browser tab. |
| Call timed out | Each tool call waits up to **5 minutes** (300 s) for compiles or for you to click Approve. Approve or reject pending cards, or retry. |
| Tool requires an active window | Open an Oleafly window and retry. Review the approval card when the tool asks for a decision. |
| Desktop bridge unavailable | Open Oleafly and enable its MCP server in Settings. |
| Saved Word tools unavailable | Run `oleafly workbench status` for the library in the client's configuration and start that service if stopped. |

## Non-goals (for now)

The tool server supports project and saved-document operations. MCP resources,
prompts, SSE push notifications, per-tool enable toggles, multi-window routing
and tunnel support remain outside this release.
