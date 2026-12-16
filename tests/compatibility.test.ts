import { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { normalizePath } from "../src/chat-image"
import { assertSafeLocalImagePath, readSafeImage, validateImageMagic } from "../src/image-security"
import {
  detectProtectedReasoning,
  insert,
  listSession,
  load,
  remove,
  toolByCallId,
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
`

describe("Storage compatibility and image validation", () => {
  let tmpDir = ""
  let dbPath = ""
  let undoDir = ""
  let prevDb: string | undefined
  let prevUndo: string | undefined

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-reg-"))
    dbPath = path.join(tmpDir, "reg.db")
    undoDir = path.join(tmpDir, "undo")
    prevDb = process.env.OCE_DB_PATH
    prevUndo = process.env.OCE_UNDO_DIR
    process.env.OCE_DB_PATH = dbPath
    process.env.OCE_UNDO_DIR = undoDir
  })

  afterEach(() => {
    if (prevDb === undefined) delete process.env.OCE_DB_PATH
    else process.env.OCE_DB_PATH = prevDb
    if (prevUndo === undefined) delete process.env.OCE_UNDO_DIR
    else process.env.OCE_UNDO_DIR = prevUndo
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  test("rejects unsafe paths before file access and checks AVIF box boundaries", () => {
    const drive = path.parse(tmpDir).root.slice(0, 2).match(/^[A-Za-z]:$/)?.[0] ?? "X:"
    const blocked = [
      "\\\\attacker.example\\share\\x.png",
      "//attacker.example/share/x.png",
      "/\\attacker\\share\\x.png",
      "\\/attacker/share/x.png",
      "\\\\?\\UNC\\attacker\\share\\x.png",
      "\\\\.\\pipe\\secret.png",
      "\\root-only-backslash.png",
      `file:///${drive}/images/a.png`,
      "file://attacker/share/a.png",
      "file:///%5c%5cattacker%5cshare%5cx.png",
      "file:///%2f%2fattacker/share/x.png",
      `${tmpDir}\\sub\\..\\a.png`,
      `${tmpDir}/sub/../a.png`,
      "relative/a.png",
      `${drive}relative.png`,
      `${path.join(tmpDir, "a.png")}\0.png`,
    ]
    for (const p of blocked) {
      expect(() => assertSafeLocalImagePath(p), p).toThrow()
      expect(() => readSafeImage(p), p).toThrow()
    }

    // Normalizing a separator must not turn a network path into a local path.
    expect(normalizePath("/images/photo.png")).toBe("/images/photo.png")
    expect(normalizePath(`${drive}/images/photo.png`)).toBe(path.win32.join(`${drive}/`, "images", "photo.png"))
    expect(normalizePath("//attacker.example/share/x.png")).toBe("//attacker.example/share/x.png")
    expect(normalizePath("/\\attacker\\share\\x.png")).toBe("/\\attacker\\share\\x.png")
    expect(normalizePath("\\/attacker/share/x.png")).toBe("\\/attacker/share/x.png")
    expect(() => assertSafeLocalImagePath(normalizePath("file:///%5c%5cattacker%5cshare%5cx.png"))).toThrow()
    expect(() => assertSafeLocalImagePath(normalizePath("file:///%2f%2fattacker/share/x.png"))).toThrow()

    // AVIF forged boxSize=12 with 'avif' outside box at offset 16 MUST be rejected!
    const forgedAvif = Buffer.alloc(32, 0)
    forgedAvif.writeUInt32BE(12, 0) // boxSize = 12 (< 16)
    forgedAvif.write("ftyp", 4, "ascii")
    forgedAvif.write("isom", 8, "ascii")
    forgedAvif.write("avif", 16, "ascii") // outside the 12-byte ftyp box!
    expect(validateImageMagic(".avif", forgedAvif)).toBe(false)

    // Valid AVIF with boxSize=24 and 'avif' inside compatible brands at offset 16 succeeds
    const validAvif = Buffer.alloc(24, 0)
    validAvif.writeUInt32BE(24, 0)
    validAvif.write("ftyp", 4, "ascii")
    validAvif.write("mif2", 8, "ascii")
    validAvif.writeUInt32BE(0, 12)
    validAvif.write("avif", 16, "ascii")
    expect(validateImageMagic(".avif", validAvif)).toBe(true)
  })

  test("recognizes protected reasoning and refuses whole-message deletion by default", () => {
    const protectedSamples: Array<[string, Record<string, unknown>, string?]> = [
      ["metadata.anthropic.signature", { type: "reasoning", text: "t", metadata: { anthropic: { signature: "sig_1" } } }],
      ["metadata.google.thoughtSignature", { type: "reasoning", text: "t", metadata: { google: { thoughtSignature: "gsig_1" } } }],
      ["encrypted_content", { type: "reasoning", text: "t", encrypted_content: "blob" }],
      ["reasoning_encrypted_content", { type: "reasoning", text: "t", reasoning_encrypted_content: "blob" }],
      ["thinkingSignature", { type: "reasoning", text: "t", thinkingSignature: "tsig" }],
      ["redacted: true", { type: "reasoning", text: "t", redacted: true }],
      ["missing part.type with fallbackType", { text: "t", signature: "sig_fallback" }, "reasoning"],
    ]
    for (const [label, sample, fallback] of protectedSamples) {
      expect(detectProtectedReasoning(sample, fallback), label).not.toBeNull()
    }

    // Benign reasoningField only should NOT be false-flagged
    expect(
      detectProtectedReasoning({
        type: "reasoning",
        text: "plain",
        providerMetadata: { openai: { reasoningField: "reasoning_content" } },
      }),
    ).toBeNull()

    // Seed a session_part message with encrypted reasoning and verify remove() refuses by default
    const db = new Database(dbPath)
    try {
      db.exec(SCHEMA_SQL)
      const insM = db.prepare("INSERT INTO session_message VALUES (?, ?, 'assistant', ?, 1000, 1000, ?)")
      const insP = db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, NULL, 1000, 1000, ?)")
      insM.run("msg_enc_part", "ses_protected", 1, JSON.stringify({ content: [] }))
      insP.run("msg_enc_part", "ses_protected", 0, "reasoning", JSON.stringify({ text: "sample", metadata: { anthropic: { signature: "sig" } } }))
      insM.run("msg_enc_legacy", "ses_protected", 2, JSON.stringify({ content: [{ type: "reasoning", text: "sample", encrypted_content: "enc" }] }))
      insM.finalize()
      insP.finalize()
    } finally {
      db.close()
    }

    expect(() => remove("msg_enc_part")).toThrow(/protected encrypted reasoning/i)
    expect(() => remove("msg_enc_legacy")).toThrow(/protected encrypted reasoning/i)
    expect(load("msg_enc_part").blocks.length).toBe(1)
    expect(load("msg_enc_legacy").blocks.length).toBe(1)
    // Explicit allowProtected: true still works if caller intentionally overrides
    expect(remove("msg_enc_part", { allowProtected: true })).toBe(true)
  })

  test("undo(insert) preserves the event sequence after the host appends messages", () => {
    const sid = "ses_sequence"
    const db = new Database(dbPath)
    try {
      db.exec(SCHEMA_SQL)
      const insM = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, 1000, 1000, ?)")
      const insE = db.prepare("INSERT INTO event_sequence VALUES (?, ?, ?)")
      insM.run("m1", sid, "user", 1, JSON.stringify({ text: "u1", metadata: { displayText: "u1" } }))
      insM.run("m2", sid, "assistant", 2, JSON.stringify({ content: [{ type: "text", text: "a1" }] }))
      insE.run(sid, 2, "owner_A")
      insM.finalize()
      insE.finalize()
    } finally {
      db.close()
    }

    // Insert a message after m1 -> seq=2, m2 shifts to seq=3, event_sequence becomes 3
    insert("m1", "inserted", "user")

    // Simulate OpenCode host appending a brand new message at seq=4 and advancing event_sequence to 4
    const db2 = new Database(dbPath)
    try {
      const s1 = db2.prepare("INSERT INTO session_message VALUES ('m_host_new', ?, 'user', 4, 2000, 2000, ?)")
      const s2 = db2.prepare("UPDATE event_sequence SET seq = 4, owner_id = 'owner_B' WHERE aggregate_id = ?")
      s1.run(sid, JSON.stringify({ text: "host msg", metadata: { displayText: "host msg" } }))
      s2.run(sid)
      s1.finalize()
      s2.finalize()
    } finally {
      db2.close()
    }

    // Undo the earlier insert -> event_sequence MUST stay >= MAX(seq) (4), NOT rewind to 2!
    const u = undo(sid)
    expect(u.ok).toBe(true)

    const verify = new Database(dbPath, { readonly: true })
    try {
      const evStmt = verify.prepare("SELECT seq, owner_id FROM event_sequence WHERE aggregate_id = ?")
      const maxStmt = verify.prepare("SELECT MAX(seq) AS m FROM session_message WHERE session_id = ?")
      const ev = evStmt.get(sid) as { seq: number; owner_id: string | null }
      const maxRow = maxStmt.get(sid) as { m: number }
      evStmt.finalize()
      maxStmt.finalize()
      expect(ev.seq).toBeGreaterThanOrEqual(maxRow.m)
      expect(ev.seq).toBe(4)
      expect(ev.owner_id).toBe("owner_B")
    } finally {
      verify.close()
    }
  })

  test("tool lookup handles both layouts and pagination advances over malformed rows", () => {
    const sid = "ses_mixed"
    const db = new Database(dbPath)
    const stmts: Array<{ finalize: () => void }> = []
    try {
      db.exec(SCHEMA_SQL)
      const insM = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, 1000, 1000, ?)")
      const insP = db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, 1000, 1000, ?)")
      stmts.push(insM, insP)
      insM.run("m_part", sid, "assistant", 1, JSON.stringify({ content: [] }))
      insP.run("m_part", sid, 2, "tool", "call_exact_part", JSON.stringify({ type: "tool", id: "call_exact_part", name: "read" }))
      insM.run(
        "m_leg",
        sid,
        "assistant",
        2,
        JSON.stringify({ content: [{ type: "text", text: "hi" }, { type: "tool", id: "call_exact_legacy", name: "shell" }] }),
      )
      // Corrupt JSON message on newest page
      insM.run("m_bad", sid, "user", 3, "{BROKEN_JSON")
    } finally {
      for (const s of stmts) s.finalize()
      db.close()
    }

    expect(toolByCallId(sid, "call_exact_part")).toEqual({ id: "m_part", at: 2 })
    expect(toolByCallId(sid, "call_exact_legacy")).toEqual({ id: "m_leg", at: 1 })
    expect(toolByCallId(sid, "call_nonexistent")).toBeNull()

    // Page of size 1 hits m_bad (seq 3) -> messages is [], but nextCursor MUST be 3 so pagination advances!
    const page1 = listSession(sid, 1, Number.MAX_SAFE_INTEGER)
    expect(page1.messages.length).toBe(0)
    expect(page1.hasMore).toBe(true)
    expect(page1.nextCursor).toBe(3)

    const page2 = listSession(sid, 2, page1.nextCursor!)
    expect(page2.messages.length).toBe(2)
    expect(page2.hasMore).toBe(false)
  })
})
