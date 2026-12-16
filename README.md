# OpenCode Desktop Context Editor

[简体中文](README.zh-CN.md) · [MIT license](LICENSE)

Edit a local [OpenCode Desktop](https://opencode.ai/docs/build/plugins/gui/) conversation without starting a new session. Change a message, insert a turn, or remove selected tool calls. Undo works per session, including for a batch of changes.

![Session context with two read calls selected in an example conversation](docs/session-context.png)

The plugin writes directly to the local SQLite database. **Back up the database before first use and wait for the current turn to finish before editing.** Use a consistent SQLite backup, not a copy of a live database file with unmerged WAL changes.

## Install from source

Use Node.js 24 and npm. The target is OpenCode Desktop V2 with the experimental GUI plugin API. The source tree does not include build artifacts.

1. Clone the repository into your global plugins directory and build it:

   ```sh
   git clone https://github.com/FangZhangTNS/opencode-desktop-context-editor.git ~/.config/opencode/plugins/opencode-desktop-context-editor
   cd ~/.config/opencode/plugins/opencode-desktop-context-editor
   npm ci
   npm run build
   ```

2. Add the directory to the `plugins` array in your global `~/.config/opencode/opencode.json` or `opencode.jsonc`. Keep any other entries. Paths are relative to the configuration file.

   ```json
   {
     "plugins": ["./plugins/opencode-desktop-context-editor"]
   }
   ```

3. Open a local session. Look for the list button near the lower right of the timeline. If it is missing, check **Settings → Extensions → Plugins** and verify that `dist/index.js` and `dist/gui-experimental.cjs` both exist. The plugin ID is `context-editor`.

To update, replace the checkout with the new source and repeat the build. Local GUI builds reload automatically. To uninstall, remove the plugin entry from the configuration. Uninstalling does not reverse edits or erase undo files.

## Use the editor

The interface starts in English. Click **中文** or **English** in the header of the session browser, message editor or insert dialog to switch languages. OpenCode remembers the choice locally across sessions, windows and restarts. Switching languages keeps your drafts, selection and search intact.

| Task | How |
| --- | --- |
| Edit or insert | Use the pencil or plus icon beside a timeline block. The plus inserts a user or assistant message **after** the anchor. Confirm the action when prompted. |
| Browse | Open the list button. The panel starts at the latest messages. Load earlier messages from the top, 30 at a time. |
| Find a block | Press `Ctrl+F` or `Cmd+F`. Use `Enter` / `Shift+Enter` to cycle through matching blocks. `Esc` clears a focused search before closing the panel. |
| Remove tool calls | Select a tool name in the sidebar, review the selected blocks, then confirm deletion. One batch creates one undo record. |
| Keep or discard drafts | Save or revert each edited message. Drafts only live in the panel. Resolve drafts before a batch deletion or undo. |
| Undo | Use the undo button at the top of the panel. Each confirmation restores the most recent operation in that session. |

Search covers **loaded blocks**: text, reasoning, tool names and input summaries. It does not search full tool outputs or restrict bulk selection to matches. Loading earlier pages expands the searchable set. The editor preserves unknown blocks during edits and treats recognized signed or encrypted reasoning as read-only by default.

## Storage and configuration

Set environment variables for the desktop process, not just the build shell. The defaults work for the standard local data layout.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OCE_DB_PATH` | `OPENCODE_DB`, then `~/.local/share/opencode/opencode.db` | Local SQLite file used for reads and writes. |
| `OCE_UNDO_DIR` | `~/.config/opencode/plugin-data/context-editor/undo` | Snapshot root. Use a separate directory for each database. |
| `OCE_UNDO_MAX_ENTRIES` | `30` | Maximum records per session; minimum `1`. |
| `OCE_UNDO_MAX_BYTES` | `52428800` | Snapshot byte budget per session (50 MiB); minimum `1024`. |

**Undo files contain original message data and may include sensitive text, attachments or tool results.** They are local JSON files, not encrypted by the plugin. Keep them out of repositories, sync folders and issue reports. Oldest records are pruned after a successful write. The newest record is retained even if it alone exceeds the budget.

For image previews, use `[[image: /path/to/image.png]]` in a message outside code. The desktop process automatically reads matching local paths and renders thumbnails. Click to enlarge. Supported formats are PNG, JPEG, GIF, WebP, BMP and AVIF, up to 8 MiB per file. The reader checks the extension and header, but does not restrict images to the current project.

## Compatibility and limits

- Supports V2 `session_message.data.content` and normalized `session_part` rows as used by OpenCode 2.4.3. The UI depends on the desktop timeline markup. Other schemas and remote sessions are not supported.
- Writes use `BEGIN IMMEDIATE`. The database and snapshot directory must both be writable. A failed snapshot write rolls back the SQL change. SQL and the filesystem do not share a crash-safe transaction.
- Undo checks the affected rows against their post-edit state. A conflict leaves the current data and snapshot in place. Older snapshots without these checks cannot detect all changes. Undo cannot retract a prompt already sent to a provider or reverse a tool's external effects.
- If an edit is not visible, finish or discard drafts and reload the window. If a database is busy, wait for the other writer to finish. Do not force an undo by modifying snapshots.

## Development

Run from the project root after `npm ci`. The unit suite requires [Bun](https://bun.sh/) 1.3; the GUI integration test uses Node.js 24 and the built bundle.

```sh
npm run typecheck
npm run build
npm test
npm run test:gui
```

`npm run watch` rebuilds the GUI, including its embedded worker. The default tests use synthetic data in temporary directories. For optional round-trip tests, set `CORPUS_DB_PATH` to an offline test database with `session_part` and at least one session of each storage layout. The tests choose sessions locally and operate on temporary copies.

When reporting a bug, include your OS, OpenCode version and steps using invented messages. Do not attach session databases, undo files, private paths or unredacted logs.
