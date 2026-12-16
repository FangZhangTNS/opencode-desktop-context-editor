import { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  batchDelete,
  detectProtectedReasoning,
  insert,
  listSession,
  listUndo,
  load,
  remove,
  save,
  toolByCallIds,
  toolInTurn,
  undo,
} from "../src/message"

const SCHEMA_SQL = `
CREATE TABLE event_sequence (
  aggregate_id text PRIMARY KEY,
  seq integer NOT NULL,
  owner_id text
);

CREATE TABLE session_message (
  id text PRIMARY KEY,
  session_id text NOT NULL,
  type text NOT NULL,
  seq integer NOT NULL,
  time_created integer NOT NULL,
  time_updated integer NOT NULL,
  data text NOT NULL
);

CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);

CREATE TABLE session_part (
  message_id text NOT NULL,
  session_id text NOT NULL,
  ordinal integer NOT NULL,
  type text NOT NULL,
  call_id text,
  time_created integer NOT NULL,
  time_updated integer NOT NULL,
  data text NOT NULL,
  CONSTRAINT session_part_pk PRIMARY KEY(message_id, ordinal)
);

CREATE INDEX session_part_session_message_idx ON session_part (session_id, message_id, ordinal);
`

type SessionDump = {
  messages: unknown[]
  parts: unknown[]
  eventSequence: unknown[]
  sha256: string
}

function dumpSessionState(dbPath: string, sessionId: string): SessionDump {
  const db = new Database(dbPath, { readonly: true })
  const stmts: Array<{ finalize: () => void }> = []
  const prep = (sql: string) => {
    const s = db.prepare(sql)
    stmts.push(s)
    return s
  }
  try {
    const messages = prep(
      "SELECT id, session_id, type, seq, time_created, time_updated, data " +
        "FROM session_message WHERE session_id = ? ORDER BY seq ASC, id ASC",
    ).all(sessionId)
    const hasPartTable = Boolean(
      prep("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'session_part' LIMIT 1").get(),
    )
    const parts = hasPartTable
      ? prep(
          "SELECT message_id, session_id, ordinal, type, call_id, time_created, time_updated, data " +
            "FROM session_part WHERE session_id = ? ORDER BY message_id ASC, ordinal ASC",
        ).all(sessionId)
      : []
    const eventSequence = prep(
      "SELECT aggregate_id, seq, owner_id FROM event_sequence WHERE aggregate_id = ?",
    ).all(sessionId)

    const payload = JSON.stringify({ messages, parts, eventSequence })
    const sha256 = crypto.createHash("sha256").update(payload).digest("hex")
    return { messages, parts, eventSequence, sha256 }
  } finally {
    for (const s of stmts) s.finalize()
    db.close()
  }
}

function seedDualTableFixture(dbPath: string): void {
  const db = new Database(dbPath)
  try {
    db.exec(SCHEMA_SQL)
    const insMsg = db.prepare(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    const insPart = db.prepare(
      "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    const insEv = db.prepare(
      "INSERT INTO event_sequence (aggregate_id, seq, owner_id) VALUES (?, ?, ?)",
    )

    // --- Session A: Legacy V2 embedded data.content ---
    const sesLegacy = "ses_legacy_v2_test"
    insMsg.run(
      "msg_leg_u1",
      sesLegacy,
      "user",
      1,
      1790000001000,
      1790000001000,
      JSON.stringify({
        text: "First legacy question",
        metadata: { displayText: "First legacy question" },
        time: { created: 1790000001000 },
      }),
    )
    insMsg.run(
      "msg_leg_a1",
      sesLegacy,
      "assistant",
      2,
      1790000002000,
      1790000002000,
      JSON.stringify({
        agent: "default",
        model: { id: "deepseek-v4.1-flash", providerID: "opencode-go" },
        content: [
          {
            type: "reasoning",
            text: "Normal DeepSeek reasoning",
            native: { reasoningField: "reasoning_content" },
          },
          {
            type: "reasoning",
            text: "Encrypted OpenAI reasoning",
            metadata: { openai: { reasoningEncryptedContent: "enc_blob_123" } },
          },
          {
            type: "tool",
            id: "call_leg_1",
            name: "read",
            state: { status: "completed", input: { filePath: "README.md" }, content: [{ type: "text", text: "ok" }] },
          },
          { type: "text", text: "Legacy assistant answer 1" },
          { type: "step-finish", reason: "stop" },
        ],
      }),
    )
    insMsg.run(
      "msg_leg_u2",
      sesLegacy,
      "user",
      3,
      1790000003000,
      1790000003000,
      JSON.stringify({
        text: "Second legacy question",
        metadata: { displayText: "Second legacy question" },
        time: { created: 1790000003000 },
      }),
    )
    insMsg.run(
      "msg_leg_a2",
      sesLegacy,
      "assistant",
      4,
      1790000004000,
      1790000004000,
      JSON.stringify({
        agent: "default",
        model: { id: "deepseek-v4.1-flash", providerID: "opencode-go" },
        content: [{ type: "text", text: "Legacy assistant answer 2" }],
      }),
    )
    insEv.run(sesLegacy, 4, "owner_legacy")

    // --- Session B: OpenCode 2.4.3 normalized session_part (and NO event_sequence row initially) ---
    const sesNew = "ses_v243_parts_test"
    insMsg.run(
      "msg_new_u1",
      sesNew,
      "user",
      10,
      1795000001000,
      1795000001000,
      JSON.stringify({
        text: "OpenCode 2.4.3 user prompt 1",
        metadata: { displayText: "OpenCode 2.4.3 user prompt 1" },
        time: { created: 1795000001000 },
      }),
    )
    insMsg.run(
      "msg_new_a1",
      sesNew,
      "assistant",
      20,
      1795000002000,
      1795000002000,
      JSON.stringify({
        agent: "default",
        model: { id: "claude-sonnet-4-5", providerID: "anthropic" },
        content: [],
        finish: "tool-calls",
      }),
    )
    insPart.run(
      "msg_new_a1",
      sesNew,
      0,
      "reasoning",
      null,
      1795000002100,
      1795000002100,
      JSON.stringify({
        type: "reasoning",
        text: "Signed Claude thinking",
        signature: "sig_abc_999",
        providerMetadata: { anthropic: { signature: "sig_abc_999" } },
      }),
    )
    insPart.run(
      "msg_new_a1",
      sesNew,
      1,
      "tool",
      "call_new_grep_1",
      1795000002200,
      1795000002200,
      JSON.stringify({
        type: "tool",
        id: "call_new_grep_1",
        name: "grep",
        state: { status: "completed", input: { pattern: "TODO" }, content: [{ type: "text", text: "match" }] },
      }),
    )
    insPart.run(
      "msg_new_a1",
      sesNew,
      2,
      "text",
      null,
      1795000002300,
      1795000002300,
      JSON.stringify({ type: "text", text: "New V2 answer body" }),
    )
    insMsg.run(
      "msg_new_u2",
      sesNew,
      "user",
      30,
      1795000003000,
      1795000003000,
      JSON.stringify({
        text: "OpenCode 2.4.3 user prompt 2",
        metadata: { displayText: "OpenCode 2.4.3 user prompt 2" },
        time: { created: 1795000003000 },
      }),
    )
    insMsg.run(
      "msg_new_a2",
      sesNew,
      "assistant",
      40,
      1795000004000,
      1795000004000,
      JSON.stringify({
        agent: "default",
        model: { id: "claude-sonnet-4-5", providerID: "anthropic" },
        content: [],
        finish: "stop",
      }),
    )
    insPart.run(
      "msg_new_a2",
      sesNew,
      0,
      "text",
      null,
      1795000004100,
      1795000004100,
      JSON.stringify({ type: "text", text: "Second V2 answer body" }),
    )
    insMsg.finalize()
    insPart.finalize()
    insEv.finalize()
  } finally {
    db.close()
  }
}

describe("opencode-desktop-context-editor dual-table SQLite & atomic Undo", () => {
  let tmpDir = ""
  let dbPath = ""
  let undoDir = ""
  let prevDbEnv: string | undefined
  let prevUndoEnv: string | undefined
  let prevEntries: string | undefined
  let prevBytes: string | undefined

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-msg-test-"))
    dbPath = path.join(tmpDir, "opencode.db")
    undoDir = path.join(tmpDir, "undo")
    seedDualTableFixture(dbPath)
    prevDbEnv = process.env.OCE_DB_PATH
    prevUndoEnv = process.env.OCE_UNDO_DIR
    prevEntries = process.env.OCE_UNDO_MAX_ENTRIES
    prevBytes = process.env.OCE_UNDO_MAX_BYTES
    delete process.env.OCE_UNDO_MAX_ENTRIES
    delete process.env.OCE_UNDO_MAX_BYTES
    process.env.OCE_DB_PATH = dbPath
    process.env.OCE_UNDO_DIR = undoDir
  })

  afterEach(() => {
    if (prevDbEnv === undefined) delete process.env.OCE_DB_PATH
    else process.env.OCE_DB_PATH = prevDbEnv
    if (prevUndoEnv === undefined) delete process.env.OCE_UNDO_DIR
    else process.env.OCE_UNDO_DIR = prevUndoEnv
    if (prevEntries === undefined) delete process.env.OCE_UNDO_MAX_ENTRIES
    else process.env.OCE_UNDO_MAX_ENTRIES = prevEntries
    if (prevBytes === undefined) delete process.env.OCE_UNDO_MAX_BYTES
    else process.env.OCE_UNDO_MAX_BYTES = prevBytes
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function hostWrite(sql: string) {
    const db = new Database(dbPath)
    try {
      db.exec(sql)
    } finally {
      db.close()
    }
  }

  function expectConflict(sessionId: string) {
    const before = dumpSessionState(dbPath, sessionId)
    const stack = listUndo(sessionId)
    const result = undo(sessionId)
    expect(result.ok).toBe(false)
    expect(result.message).toContain("conflict")
    expect(result.remaining).toBe(stack.count)
    expect(listUndo(sessionId)).toEqual(stack)
    expect(dumpSessionState(dbPath, sessionId).sha256).toBe(before.sha256)
  }

  test("failed writes cannot evict an earlier committed undo at the entry limit", () => {
    const sid = "ses_legacy_v2_test"
    process.env.OCE_UNDO_MAX_ENTRIES = "1"
    save("msg_leg_u1", "first", [])
    const first = listUndo(sid)
    hostWrite(`CREATE TRIGGER fail_write BEFORE UPDATE ON session_message
      BEGIN SELECT RAISE(ABORT, 'forced failure'); END`)
    expect(() => save("msg_leg_u1", "second", [])).toThrow(/forced failure/)
    expect(listUndo(sid)).toEqual(first)
    hostWrite("DROP TRIGGER fail_write")
    save("msg_leg_u1", "third", [])
    expect(listUndo(sid).count).toBe(1)
    expect(undo(sid).ok).toBe(true)
    expect(load("msg_leg_u1").text).toBe("first")
    expect(listUndo(sid).count).toBe(0)
  })

  test("a snapshot write error rolls back the entire SQL mutation", () => {
    const sid = "ses_v243_parts_test"
    const before = dumpSessionState(dbPath, sid)
    fs.writeFileSync(undoDir, "not a directory")
    expect(() => insert("msg_new_u1", "must roll back", "assistant")).toThrow()
    expect(dumpSessionState(dbPath, sid).sha256).toBe(before.sha256)
  })

  test("retention keeps a contiguous undo stack even when the newest snapshot alone exceeds budget", () => {
    const sid = "ses_legacy_v2_test"
    process.env.OCE_UNDO_MAX_BYTES = "2048"
    const large = "\u00e9".repeat(1200)
    save("msg_leg_u1", large, [])
    save("msg_leg_u1", "small", [])
    expect(listUndo(sid).count).toBe(1)
    expect(listUndo(sid).entries[0].bytes).toBeGreaterThan(2048)
    save("msg_leg_u1", "latest", [])
    expect(listUndo(sid).count).toBe(1)
    expect(undo(sid).ok).toBe(true)
    expect(load("msg_leg_u1").text).toBe("small")
  })

  test("an over-budget middle entry cuts off older entries as well", () => {
    const sid = "ses_legacy_v2_test"
    save("msg_leg_u1", "x".repeat(3000), [])
    save("msg_leg_u1", "small", [])
    process.env.OCE_UNDO_MAX_BYTES = "2048"
    save("msg_leg_u1", "latest", [])
    expect(listUndo(sid).count).toBe(1)
  })

  test("missing or broken metadata rebuilds from UTF-8 snapshots and legacy v1 remains undoable", () => {
    const sid = "ses_legacy_v2_test"
    const dir = path.join(undoDir, sid)
    hostWrite(`UPDATE session_message SET data = '{"text":"Caf\u00e9"}' WHERE id = 'msg_leg_u1'`)
    const before = dumpSessionState(dbPath, sid)
    save("msg_leg_u1", "edited", [])
    const entry = listUndo(sid).entries[0]
    const file = path.join(dir, `${entry.opId}.json`)
    expect(entry.bytes).toBe(fs.statSync(file).size)
    const snapshot = JSON.parse(fs.readFileSync(file, "utf8"))
    delete snapshot.afterUpdated
    fs.writeFileSync(file, JSON.stringify(snapshot))
    const index = path.join(dir, "index.json")
    fs.writeFileSync(index, "{")
    expect(listUndo(sid).entries[0].bytes).toBe(fs.statSync(file).size)
    fs.renameSync(index, `${index}.backup`)
    expect(listUndo(sid).count).toBe(1)
    expect(undo(sid).ok).toBe(true)
    expect(dumpSessionState(dbPath, sid).sha256).toBe(before.sha256)
  })

  test("save detects a host update and keeps the snapshot available for retry", () => {
    const sid = "ses_legacy_v2_test"
    save("msg_leg_u1", "edited", [])
    hostWrite("UPDATE session_message SET time_updated = time_updated + 1 WHERE id = 'msg_leg_u1'")
    expectConflict(sid)
    hostWrite("UPDATE session_message SET time_updated = time_updated - 1 WHERE id = 'msg_leg_u1'")
    expect(undo(sid).ok).toBe(true)
  })

  test("a damaged top snapshot cannot cause an older operation to be undone instead", () => {
    const sid = "ses_legacy_v2_test"
    save("msg_leg_u1", "first", [])
    save("msg_leg_u2", "second", [])
    const latest = listUndo(sid).entries[0]
    fs.writeFileSync(path.join(undoDir, sid, `${latest.opId}.json`), "{")
    expect(() => undo(sid)).toThrow()
    expect(load("msg_leg_u1").text).toBe("first")
    expect(load("msg_leg_u2").text).toBe("second")
  })

  test("a part-only host change blocks the entire batch, including deleted messages", () => {
    const sid = "ses_v243_parts_test"
    batchDelete(sid, [{ id: "msg_new_a1", ats: [1] }, { id: "msg_new_u2", ats: [0] }])
    hostWrite(`UPDATE session_part SET data = '{"type":"text","text":"host"}'
      WHERE message_id = 'msg_new_a1' AND ordinal = 1`)
    expectConflict(sid)
  })

  test("undo remove refuses to overwrite a recreated message", () => {
    remove("msg_leg_u1")
    hostWrite(`INSERT INTO session_message VALUES ('msg_leg_u1', 'ses_legacy_v2_test', 'user', 1, 1, 1, '{}')`)
    expectConflict("ses_legacy_v2_test")
  })

  test("undo insert checks both the inserted message and shifted sequence positions", () => {
    const sid = "ses_v243_parts_test"
    const inserted = insert("msg_new_u1", "added")
    hostWrite(`UPDATE session_message SET time_updated = time_updated + 1 WHERE id = '${inserted.id}'`)
    expectConflict(sid)
    hostWrite(`UPDATE session_message SET time_updated = time_updated - 1 WHERE id = '${inserted.id}';
      UPDATE session_message SET seq = 50 WHERE id = 'msg_new_a2'`)
    expectConflict(sid)
    hostWrite(`UPDATE session_message SET seq = 41 WHERE id = 'msg_new_a2';
      INSERT INTO session_message VALUES ('host', '${sid}', 'user', 40, 1, 1, '{}')`)
    expectConflict(sid)
  })

  test("listSession pagination has exact hasMore with no off-by-one bug", () => {
    const exact = listSession("ses_legacy_v2_test", 4)
    expect(exact.messages.length).toBe(4)
    expect(exact.hasMore).toBe(false)

    const page1 = listSession("ses_legacy_v2_test", 2)
    expect(page1.messages.length).toBe(2)
    expect(page1.hasMore).toBe(true)
    expect(page1.messages.map((m) => m.id)).toEqual(["msg_leg_u2", "msg_leg_a2"])

    const page2 = listSession("ses_legacy_v2_test", 2, page1.messages[0].seq)
    expect(page2.messages.length).toBe(2)
    expect(page2.hasMore).toBe(false)
    expect(page2.messages.map((m) => m.id)).toEqual(["msg_leg_u1", "msg_leg_a1"])
  })

  test("page previews preserve mixed layouts, skip malformed parts and retain raw pagination cursors", () => {
    const sid = "ses_v243_parts_test"
    hostWrite(`
      INSERT INTO session_message VALUES ('embedded','${sid}','assistant',42,1,1,
        '{"content":[{"type":"tool","name":"read","state":{"input":{"filePath":"a.ts"},"output":"long"}}]}');
      INSERT INTO session_part VALUES ('msg_new_a2','${sid}',8,'tool',NULL,1,1,
        '{"name":"read","state":{"input":{"filePath":"b.ts"},"content":["huge"]}}');
      UPDATE session_part SET data = '{broken' WHERE message_id = 'msg_new_a1' AND ordinal = 1;
    `)
    const page = listSession(sid, 4)
    expect(page.messages.map((m) => m.id)).toEqual(["msg_new_u2", "msg_new_a2", "embedded"])
    expect(page.nextCursor).toBe(20)
    expect(page.hasMore).toBe(true)
    expect(page.messages[1].blocks[1]).toMatchObject({ at: 8, kind: "tool", name: "read", summary: "b.ts", size: 0 })
    expect(page.messages[2].blocks[0]).toMatchObject({ at: 0, kind: "tool", name: "read", summary: "a.ts", size: 0 })
    expect(load("msg_new_a2").blocks[1].size).toBeGreaterThan(0)
    expect(listSession(sid, 4, page.nextCursor!).messages[0].id).toBe("msg_new_u1")
  })

  test("batch tool lookup preserves order, exact-match priority, mixed turn ordinals and session scope", () => {
    const sid = "ses_v243_parts_test"
    hostWrite(`
      INSERT INTO session_message VALUES ('legacy','${sid}','assistant',15,1,1,
        '{"content":[null,{"type":"tool","callID":"call_embedded","name":"Grep"}]}');
      UPDATE session_message SET data = '{"content":[{"type":"tool","id":"stale","name":"grep"}]}'
        WHERE id = 'msg_new_a2';
      INSERT INTO session_part VALUES ('msg_new_a1','${sid}',4,'tool',NULL,1,1,'{bad');
      INSERT INTO session_part VALUES ('msg_new_a1','${sid}',5,'tool',NULL,1,1,'{"name":"grep","callID":"alias"}');
      INSERT INTO session_part VALUES ('msg_new_a1','${sid}',6,'tool','alias',1,1,'{"name":"grep","id":"other"}');
    `)
    const direct = { id: "msg_new_a1", at: 6 }
    const embedded = { id: "legacy", at: 1 }
    expect(toolByCallIds(sid, ["alias", "call_embedded", "alias", "other", "stale", "call_leg_1", "", "missing"]))
      .toEqual([direct, embedded, direct, direct, null, null, null, null])
    expect(toolByCallIds(sid, [])).toEqual([])
    expect(toolInTurn("msg_new_a1", "grep", 0)).toEqual(embedded)
    expect(toolInTurn("msg_new_u1", "GREP", 1)).toEqual({ id: "msg_new_a1", at: 1 })
    expect(toolInTurn("msg_new_u1", "grep", 2)).toEqual({ id: "msg_new_a1", at: 5 })
    expect(toolInTurn("msg_new_u1", "grep", 3)).toEqual(direct)
    expect(toolInTurn("msg_new_u2", "grep", 0)).toBeNull()
  })

  test("embedded pages and tool lookup work without a session_part table", () => {
    hostWrite("DROP TABLE session_part")
    const sid = "ses_legacy_v2_test"
    expect(listSession(sid).messages[1].blocks[2].summary).toBe("README.md")
    expect(toolByCallIds(sid, ["unknown", "call_leg_1"])).toEqual([null, { id: "msg_leg_a1", at: 2 }])
    expect(toolInTurn("msg_leg_u1", "read", 0)).toEqual({ id: "msg_leg_a1", at: 2 })
  })

  test("detectProtectedReasoning distinguishes encrypted/signed blocks from plain DeepSeek reasoning", () => {
    expect(
      detectProtectedReasoning({
        type: "reasoning",
        text: "plain",
        native: { reasoningField: "reasoning_content" },
      }),
    ).toBeNull()
    expect(detectProtectedReasoning({ type: "reasoning", text: "x", signature: "sig" })).not.toBeNull()
    expect(detectProtectedReasoning({ type: "reasoning", text: "x", encrypted: true })).not.toBeNull()
    expect(
      detectProtectedReasoning({ type: "reasoning", text: "x", reasoningEncryptedContent: "abc" }),
    ).not.toBeNull()
    expect(
      detectProtectedReasoning({ type: "reasoning", text: "x", thoughtSignature: "gem_sig" }),
    ).not.toBeNull()
    expect(
      detectProtectedReasoning({ type: "reasoning", text: "x", providerMetadata: { anthropic: {} } }),
    ).not.toBeNull()
    expect(
      detectProtectedReasoning({ type: "reasoning", text: "x", metadata: { openai: { id: "r1" } } }),
    ).not.toBeNull()
    expect(detectProtectedReasoning({ type: "redacted_thinking", text: "" })).not.toBeNull()
  })

  test("Legacy V2: edit, batchDelete (protected reasoning preserved), insert, remove, and 100% SHA256 Undo", () => {
    const sessionId = "ses_legacy_v2_test"
    const before = dumpSessionState(dbPath, sessionId)

    // 1. Edit text block while attempting to tamper with protected reasoning block
    const loaded = load("msg_leg_a1")
    expect(loaded.blocks[0].protected).toBeUndefined()
    expect(loaded.blocks[1].protected).toBe(true)
    const editedBlocks = loaded.blocks.map((b) =>
      b.at === 3
        ? { ...b, text: "Edited legacy answer 1" }
        : b.at === 1
          ? { ...b, text: "TAMPERED" }
          : b,
    )
    const saved = save("msg_leg_a1", "", editedBlocks)
    expect(saved.blocks.find((b) => b.at === 3)?.text).toBe("Edited legacy answer 1")
    expect(saved.blocks.find((b) => b.at === 1)?.text).toBe("Encrypted OpenAI reasoning")

    // 2. toolInTurn resolves legacy tool
    expect(toolInTurn("msg_leg_u1", "read", 0)).toEqual({ id: "msg_leg_a1", at: 2 })

    // 3. batchDelete: target protected block (at=1) + tool block (at=2) + whole user msg_leg_u2
    const batch = batchDelete(sessionId, [
      { id: "msg_leg_a1", ats: [1, 2] },
      { id: "msg_leg_u2", ats: [0] },
    ])
    expect(batch.skippedProtected).toBe(1)
    expect(batch.deletedBlocks).toBe(2)
    expect(batch.deletedMessages).toBe(1)
    expect(batch.opId).not.toBeNull()
    const afterBatch = load("msg_leg_a1")
    expect(afterBatch.blocks.some((b) => b.protected && b.text === "Encrypted OpenAI reasoning")).toBe(true)
    expect(afterBatch.blocks.some((b) => b.kind === "tool")).toBe(false)

    // 4. Insert user + assistant messages
    const insertedUser = insert("msg_leg_u1", "Inserted legacy user", "user")
    expect(insertedUser.kind).toBe("user")
    const insertedAssistant = insert(insertedUser.id, "Inserted legacy assistant", "assistant")
    expect(insertedAssistant.kind).toBe("assistant")
    expect(insertedAssistant.blocks[0].text).toBe("Inserted legacy assistant")

    // 5. Remove msg_leg_a2
    expect(remove("msg_leg_a2")).toBe(true)

    // Verify 5 undo snapshots exist
    expect(listUndo(sessionId).count).toBe(5)

    // 6. Undo all 5 operations in LIFO order
    for (let i = 0; i < 5; i += 1) {
      const res = undo(sessionId)
      expect(res.ok).toBe(true)
    }
    expect(listUndo(sessionId).count).toBe(0)
    expect(undo(sessionId).ok).toBe(false)

    const afterUndo = dumpSessionState(dbPath, sessionId)
    expect(afterUndo.sha256).toBe(before.sha256)
    expect(afterUndo.messages).toEqual(before.messages)
    expect(afterUndo.parts).toEqual(before.parts)
    expect(afterUndo.eventSequence).toEqual(before.eventSequence)
  })

  test("OpenCode 2.4.3 session_part: edit, batchDelete, insert (with missing event_sequence MAX(seq) init), and 100% SHA256 Undo", () => {
    const sessionId = "ses_v243_parts_test"
    const before = dumpSessionState(dbPath, sessionId)
    expect(before.eventSequence.length).toBe(0)

    // 1. Load & verify session_part blocks + protected reasoning
    const loaded = load("msg_new_a1")
    expect(loaded.blocks.length).toBe(3)
    expect(loaded.blocks[0].protected).toBe(true)
    expect(loaded.blocks[1].kind).toBe("tool")
    expect(loaded.blocks[1].name).toBe("grep")
    expect(loaded.blocks[2].text).toBe("New V2 answer body")

    // 2. toolInTurn resolves session_part tool
    expect(toolInTurn("msg_new_u1", "grep", 0)).toEqual({ id: "msg_new_a1", at: 1 })

    // 3. Edit text block in session_part
    const edited = save(
      "msg_new_a1",
      "",
      loaded.blocks.map((b) => (b.at === 2 ? { ...b, text: "Updated 2.4.3 part text" } : b)),
    )
    expect(edited.blocks.find((b) => b.kind === "text")?.text).toBe("Updated 2.4.3 part text")

    // 4. batchDelete protected reasoning (at=0) + tool (at=1) + second assistant text (msg_new_a2 at=0)
    const batch = batchDelete(sessionId, [
      { id: "msg_new_a1", ats: [0, 1] },
      { id: "msg_new_a2", ats: [0] },
    ])
    expect(batch.skippedProtected).toBe(1)
    expect(batch.deletedBlocks).toBe(2)
    expect(batch.deletedMessages).toBe(1)

    // 5. Insert assistant after msg_new_u1 (seq 10) while max seq is 30 -> shifts 20->21, 30->31;
    //    missing event_sequence MUST be initialized to MAX(seq) = 31 (NOT anchor.seq + 1 = 11!)
    const insAsst = insert("msg_new_u1", "Inserted 2.4.3 assistant", "assistant")
    expect(insAsst.kind).toBe("assistant")
    expect(insAsst.blocks.length).toBe(1)
    expect(insAsst.blocks[0].text).toBe("Inserted 2.4.3 assistant")

    const verifyDb = new Database(dbPath, { readonly: true })
    try {
      const partStmt = verifyDb.prepare("SELECT ordinal, type, data FROM session_part WHERE message_id = ?")
      const partRows = partStmt.all(insAsst.id) as Array<{ ordinal: number; type: string; data: string }>
      partStmt.finalize()
      expect(partRows.length).toBe(1)
      expect(partRows[0].ordinal).toBe(0)
      expect(partRows[0].type).toBe("text")

      const evStmt = verifyDb.prepare("SELECT seq FROM event_sequence WHERE aggregate_id = ?")
      const evRow = evStmt.get(sessionId) as { seq: number } | undefined
      evStmt.finalize()
      expect(evRow?.seq).toBe(31)
    } finally {
      verifyDb.close()
    }

    // 6. Undo all 3 operations and assert byte-exact restoration (including event_sequence deletion!)
    expect(listUndo(sessionId).count).toBe(3)
    expect(undo(sessionId).ok).toBe(true)
    expect(undo(sessionId).ok).toBe(true)
    expect(undo(sessionId).ok).toBe(true)
    expect(listUndo(sessionId).count).toBe(0)

    const afterUndo = dumpSessionState(dbPath, sessionId)
    expect(afterUndo.sha256).toBe(before.sha256)
    expect(afterUndo.messages).toEqual(before.messages)
    expect(afterUndo.parts).toEqual(before.parts)
    expect(afterUndo.eventSequence).toEqual(before.eventSequence)
  })
})

// Opt in explicitly. Session IDs stay local and never appear in test names.
const realCorpusPath = process.env.CORPUS_DB_PATH

if (realCorpusPath) {
  describe("real corpus dual-table verification", () => {
    for (const layout of ["embedded", "normalized"]) {
      test(`${layout}: paginate, edit, insert, undo byte-exact`, () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-corpus-"))
        const dbCopy = path.join(tmpDir, "corpus-copy.db")
        const undoDir = path.join(tmpDir, "undo")
        const prevDb = process.env.OCE_DB_PATH
        const prevUndo = process.env.OCE_UNDO_DIR
        process.env.OCE_DB_PATH = dbCopy
        process.env.OCE_UNDO_DIR = undoDir

        try {
          fs.copyFileSync(realCorpusPath, dbCopy)
          const db = new Database(dbCopy, { readonly: true })
          let target: { id: string } | null
          try {
            const lookup = db.prepare(`
              SELECT m.session_id AS id FROM session_message m
              WHERE m.type = 'assistant' AND EXISTS (
                SELECT 1 FROM session_part p WHERE p.session_id = m.session_id
              ) = ?
              GROUP BY m.session_id ORDER BY COUNT(*) DESC, m.session_id LIMIT 1
            `)
            target = lookup.get(Number(layout === "normalized")) as { id: string } | null
            lookup.finalize()
          } finally {
            db.close()
          }
          if (!target) throw new Error(`Test database needs a ${layout} session`)
          const before = dumpSessionState(dbCopy, target.id)
          const page = listSession(target.id, 10)
          expect(page.messages.length).toBeGreaterThan(0)

          const editable = page.messages.find((m) =>
            m.blocks.some((b) => (b.kind === "text" || b.kind === "reasoning") && !b.protected),
          )
          let ops = 0
          if (editable) {
            const full = load(editable.id)
            const editedBlocks = full.blocks.map((b) =>
              b.kind === "text" && !b.protected ? { ...b, text: `${b.text}\n[test-edit]` } : b,
            )
            save(editable.id, editedBlocks[0]?.text ?? "", editedBlocks)
            ops += 1
          }

          insert(page.messages[0].id, "Corpus test inserted assistant", "assistant")
          ops += 1

          for (let i = 0; i < ops; i += 1) {
            expect(undo(target.id).ok).toBe(true)
          }

          const after = dumpSessionState(dbCopy, target.id)
          expect(after.sha256).toBe(before.sha256)
        } finally {
          if (prevDb === undefined) delete process.env.OCE_DB_PATH
          else process.env.OCE_DB_PATH = prevDb
          if (prevUndo === undefined) delete process.env.OCE_UNDO_DIR
          else process.env.OCE_UNDO_DIR = prevUndo
          fs.rmSync(tmpDir, { recursive: true, force: true })
        }
      })
    }
  })
}
