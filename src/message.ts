// Safe dual-table SQLite message store and row-level atomic Undo for OpenCode.
//
// Supports both storage layouts transparently:
//   - OpenCode 2.4.3+ (`session_part` normalized table + `session_message`)
//   - Legacy V2 (`session_message.data.content[]` embedded array)
//
// Safety invariants:
//   - `PRAGMA busy_timeout = 8000` is enforced on every connection.
//   - Every mutation (`save`, `remove`, `batchDelete`, `insert`, `undo`) runs
//     inside a `BEGIN IMMEDIATE ... COMMIT` transaction with `ROLLBACK` on error.
//   - Encrypted/signed reasoning blocks are strictly protected by default.
//   - All `node:*` and `bun:sqlite` built-ins are required lazily inside
//     functions so the GUI bundle evaluates cleanly in Electron renderer.

import {
  type EventSequenceBefore,
  type PostMutationStamp,
  type RawMessageRow,
  type RawPartRow,
  type ShiftedRow,
  type UndoEntryMeta,
  type UndoOp,
  type UndoSnapshot,
  commitUndoSnapshot,
  createOpId,
  deleteUndoSnapshot,
  listUndoSnapshots,
  readLatestUndoSnapshot,
  writeUndoSnapshot,
} from "./undo"

declare const require: (id: string) => unknown

export type BlockKind = "reasoning" | "text" | "tool" | "raw"

export type Block = {
  kind: BlockKind
  /** `session_part.ordinal` for 2.4.3+ rows, `data.content` index for legacy V2, or 0 for user rows. */
  at: number
  /** Editable body. Empty for tool/raw blocks. */
  text: string
  /** Tool name (e.g. shell / edit / read) or raw part type. */
  name?: string
  /** One-line input summary for telling two calls of the same tool apart. */
  summary?: string
  /** Result size in characters, populated when loading a single message. */
  size?: number
  /** True when the block carries encrypted reasoning signatures or providerMetadata. */
  protected?: boolean
  /** Human-readable reason why the block is protected. */
  protectedReason?: string
}

export type Loaded = {
  id: string
  kind: "user" | "assistant"
  text: string
  blocks: Block[]
}

export type SessionMessage = {
  id: string
  type: "user" | "assistant"
  seq: number
  text: string
  blocks: Block[]
}

export type SessionWindow = {
  messages: SessionMessage[]
  hasMore: boolean
  /** Earliest `seq` seen in the raw SQL page (advances pagination even when rows fail to parse). */
  nextCursor: number | null
}

export type BatchDeleteItem = {
  id: string
  ats: readonly number[]
}

export type BatchDeleteResult = {
  deletedMessages: number
  deletedBlocks: number
  skippedProtected: number
  opId: string | null
}

export type UndoResult = {
  ok: boolean
  opId?: string
  op?: UndoOp
  summary?: string
  restoredMessages?: number
  restoredParts?: number
  remaining: number
  message: string
}

export type UndoListResult = {
  count: number
  entries: UndoEntryMeta[]
}

type StatementLike = {
  get: (...args: unknown[]) => unknown
  all: (...args: unknown[]) => unknown
  iterate: (...args: unknown[]) => Iterable<unknown>
  run: (...args: unknown[]) => unknown
  finalize?: () => void
}

export type DatabaseLike = {
  prepare: (sql: string) => StatementLike
  exec: (sql: string) => void
  close: () => void
}

function databasePath(): string {
  const override = process.env.OCE_DB_PATH || process.env.OPENCODE_DB
  if (override) return override
  const os = require("node:os") as { homedir: () => string }
  const path = require("node:path") as { join: (...parts: string[]) => string }
  return path.join(os.homedir(), ".local", "share", "opencode", "opencode.db")
}

function openDatabase(dbPath: string): DatabaseLike {
  // Construct specifier dynamically so Vite/Rolldown never hoists or stubs bun:sqlite in the GUI bundle.
  const bunSqliteSpec = ["bun", "sqlite"].join(":")
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
    try {
      const bunSqlite = require(bunSqliteSpec) as { Database?: new (path: string) => DatabaseLike }
      if (bunSqlite?.Database) return new bunSqlite.Database(dbPath)
    } catch {
      /* fall through to node:sqlite */
    }
  }
  try {
    const nodeSqlite = require("node:sqlite") as { DatabaseSync?: new (path: string) => DatabaseLike }
    if (nodeSqlite?.DatabaseSync) return new nodeSqlite.DatabaseSync(dbPath)
  } catch (nodeError) {
    try {
      const bunSqlite = require(bunSqliteSpec) as { Database?: new (path: string) => DatabaseLike }
      if (bunSqlite?.Database) return new bunSqlite.Database(dbPath)
    } catch {
      throw nodeError
    }
  }
  throw new Error("no compatible SQLite runtime available (expected node:sqlite or bun:sqlite)")
}

function withDatabase<T>(fn: (db: DatabaseLike) => T): T {
  const rawDb = openDatabase(databasePath())
  const stmts: StatementLike[] = []
  const trackedDb: DatabaseLike = {
    prepare(sql: string) {
      const stmt = rawDb.prepare(sql)
      stmts.push(stmt)
      return stmt
    },
    exec(sql: string) {
      rawDb.exec(sql)
    },
    close() {
      rawDb.close()
    },
  }
  try {
    trackedDb.exec("PRAGMA busy_timeout = 8000;")
    return fn(trackedDb)
  } finally {
    for (const stmt of stmts) {
      try {
        stmt.finalize?.()
      } catch {
        /* ignore already finalized statement */
      }
    }
    rawDb.close()
  }
}

function withImmediateTransaction<T>(db: DatabaseLike, fn: (capture: (before: UndoSnapshot) => void) => T): T {
  let snapshot: UndoSnapshot | undefined
  let pending: ReturnType<typeof writeUndoSnapshot> | undefined
  let result: T
  db.exec("BEGIN IMMEDIATE")
  try {
    result = fn((before) => { snapshot = before })
    if (snapshot) {
      // Capture both sides under the same SQLite lock and serialize the snapshot just once.
      snapshot.afterUpdated = mutationStamps(db, snapshot)
      pending = writeUndoSnapshot(snapshot)
    }
    db.exec("COMMIT")
  } catch (error) {
    if (pending) deleteUndoSnapshot(pending.filePath)
    try {
      db.exec("ROLLBACK")
    } catch {
      /* ignore rollback error if already rolled back */
    }
    throw error
  }
  if (pending) commitUndoSnapshot(pending)
  return result
}

function mutationStamps(db: DatabaseLike, snapshot: UndoSnapshot): PostMutationStamp[] {
  const ids = snapshot.insertedMessageId ? [snapshot.insertedMessageId] : snapshot.messages.map((row) => row.id)
  const message = db.prepare(
    "SELECT session_id, type, seq, time_created, time_updated, data FROM session_message WHERE id = ?",
  )
  const parts = hasSessionPartTable(db)
    ? db.prepare(
        "SELECT session_id, ordinal, type, call_id, time_created, time_updated, data " +
          "FROM session_part WHERE message_id = ? ORDER BY ordinal",
      )
    : null
  const crypto = require("node:crypto") as typeof import("node:crypto")
  return ids.map((id) => {
    const row = message.get(id) as Omit<RawMessageRow, "id"> | undefined
    // Host streaming may update only a part, without advancing the parent timestamp.
    const hash = crypto.createHash("sha256")
    // Feed large tool results directly, with length-prefixed boundaries, instead of escaping them again.
    const add = ({ data, ...fields }: { data: string }) => {
      hash.update(JSON.stringify([fields, data.length])).update(data)
    }
    if (row) add(row)
    for (const part of (parts?.all(id) ?? []) as RawPartRow[]) add(part)
    return { id, timeUpdated: row?.time_updated ?? null, digest: hash.digest("hex") }
  })
}

function hasUndoConflict(db: DatabaseLike, snapshot: UndoSnapshot): boolean {
  if (snapshot.afterUpdated) {
    const actual = mutationStamps(db, snapshot)
    if (snapshot.afterUpdated.length !== actual.length) return true
    for (const [i, expected] of snapshot.afterUpdated.entries()) {
      const current = actual[i]
      if (expected.id !== current.id || expected.timeUpdated !== current.timeUpdated || expected.digest !== current.digest) {
        return true
      }
    }
  }
  if (snapshot.op === "insert") {
    const position = db.prepare("SELECT seq FROM session_message WHERE session_id = ? AND id = ?")
    const occupant = db.prepare("SELECT id FROM session_message WHERE session_id = ? AND seq = ?")
    const moving = new Set(snapshot.shiftedRows?.map((row) => row.id))
    for (const row of snapshot.shiftedRows ?? []) {
      const current = position.get(snapshot.sessionId, row.id) as { seq: number } | undefined
      if (current?.seq !== row.newSeq) return true
      const target = occupant.get(snapshot.sessionId, row.oldSeq) as { id: string } | undefined
      if (target && target.id !== snapshot.insertedMessageId && !moving.has(target.id)) return true
    }
  } else {
    const occupied = db.prepare("SELECT 1 FROM session_message WHERE session_id = ? AND seq = ? AND id <> ?")
    if (snapshot.messages.some((row) => occupied.get(snapshot.sessionId, row.seq, row.id))) return true
  }
  return false
}

function hasSessionPartTable(db: DatabaseLike): boolean {
  const found = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'session_part' LIMIT 1")
    .get() as { ok?: number } | undefined
  return Boolean(found?.ok)
}

function readFullRow(db: DatabaseLike, id: string): RawMessageRow {
  const row = db
    .prepare(
      "SELECT id, session_id, type, seq, time_created, time_updated, data FROM session_message WHERE id = ?",
    )
    .get(id) as RawMessageRow | undefined
  if (!row) throw new Error(`no such message: ${id}`)
  return row
}

function readPartRows(db: DatabaseLike, messageId: string): RawPartRow[] {
  if (!hasSessionPartTable(db)) return []
  return db
    .prepare(
      "SELECT message_id, session_id, ordinal, type, call_id, time_created, time_updated, data " +
        "FROM session_part WHERE message_id = ? ORDER BY ordinal ASC",
    )
    .all(messageId) as RawPartRow[]
}

function isSessionPartMode(db: DatabaseLike, sessionId: string): boolean {
  if (!hasSessionPartTable(db)) return false
  const hasAnyPart = db
    .prepare("SELECT 1 AS ok FROM session_part WHERE session_id = ? LIMIT 1")
    .get(sessionId) as { ok?: number } | undefined
  if (hasAnyPart?.ok) return true

  const latestAssistant = db
    .prepare(
      "SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq DESC LIMIT 1",
    )
    .get(sessionId) as { data: string } | undefined
  if (!latestAssistant) return false
  try {
    const parsed = JSON.parse(latestAssistant.data) as { content?: unknown }
    return Array.isArray(parsed.content) && parsed.content.length === 0
  } catch {
    return false
  }
}

function hasNonEmptyObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0)
}

function hasTruthyValue(value: unknown): boolean {
  if (typeof value === "boolean") return value
  if (typeof value === "string") return value.trim().length > 0
  if (typeof value === "number") return value !== 0
  if (value && typeof value === "object") return Object.keys(value).length > 0
  return false
}

const PROTECTED_REASONING_KEYS = new Set([
  "signature",
  "thinkingsignature",
  "thoughtsignature",
  "encrypted",
  "encryptedcontent",
  "encrypted_content",
  "reasoningencryptedcontent",
  "reasoning_encrypted_content",
  "redacted_thinking",
  "redactedthinking",
  "itemid",
])

function isBenignReasoningFieldOnly(meta: Record<string, unknown>): boolean {
  const keys = Object.keys(meta)
  if (keys.length !== 1) return false
  const inner = meta[keys[0]]
  if (!hasNonEmptyObject(inner)) return false
  const innerKeys = Object.keys(inner)
  return innerKeys.length === 1 && innerKeys[0] === "reasoningField"
}

function collectProtectedReasons(
  value: unknown,
  reasons: Set<string>,
  prefix: string,
  depth: number,
  skipTopKey?: string,
): void {
  if (!value || typeof value !== "object" || depth > 4) return
  if (Array.isArray(value)) {
    for (const item of value) collectProtectedReasons(item, reasons, prefix, depth + 1)
    return
  }
  const obj = value as Record<string, unknown>
  for (const [key, val] of Object.entries(obj)) {
    if (depth === 0 && skipTopKey && key === skipTopKey) continue
    const lower = key.toLowerCase()
    const fullKey = prefix ? `${prefix}.${key}` : key
    if (lower === "redacted" && val === true) {
      reasons.add(fullKey)
      continue
    }
    if (PROTECTED_REASONING_KEYS.has(lower) && hasTruthyValue(val)) {
      reasons.add(fullKey)
      continue
    }
    if ((lower.includes("encrypt") || lower.includes("signature")) && hasTruthyValue(val)) {
      reasons.add(fullKey)
      continue
    }
    if (lower === "openai" && hasNonEmptyObject(val)) {
      reasons.add(fullKey)
      continue
    }
    if (val && typeof val === "object") {
      collectProtectedReasons(val, reasons, fullKey, depth + 1)
    }
  }
}

/**
 * Detects encrypted/signed reasoning blocks (OpenAI encrypted reasoning,
 * Anthropic thinking signatures / redacted_thinking, Gemini thoughtSignature,
 * nested `metadata.<provider>.*`, snake_case encrypted fields, or non-benign
 * `providerMetadata`) that must not be mutated or deleted by default.
 */
export function detectProtectedReasoning(
  part: Record<string, unknown>,
  fallbackType?: string,
): string | null {
  const type = String(part.type ?? fallbackType ?? "")
  if (type === "redacted_thinking" || part.redacted === true) {
    return type === "redacted_thinking" ? "Protected reasoning (redacted_thinking)" : "Protected reasoning (redacted)"
  }
  if (type !== "reasoning") return null

  const reasons = new Set<string>()
  const benignProviderMeta =
    hasNonEmptyObject(part.providerMetadata) && isBenignReasoningFieldOnly(part.providerMetadata)
  collectProtectedReasons(part, reasons, "", 0, benignProviderMeta ? "providerMetadata" : undefined)

  if (hasNonEmptyObject(part.providerMetadata) && !benignProviderMeta) {
    reasons.add("providerMetadata")
  }

  if (reasons.size === 0) return null
  return `Protected reasoning (${Array.from(reasons).join(", ")})`
}

function summarize(input: unknown): string {
  if (!input || typeof input !== "object") return ""
  const record = input as Record<string, unknown>
  for (const key of ["command", "filePath", "pattern", "url", "description", "prompt", "path"]) {
    const value = record[key]
    if (typeof value === "string" && value.trim()) {
      return value.trim().replace(/\s+/g, " ").slice(0, 120)
    }
  }
  const text = JSON.stringify(input)
  return text === "{}" ? "" : text.slice(0, 120)
}

function partToBlock(part: Record<string, unknown>, at: number, sizes: boolean, fallbackType?: string): Block {
  const type = String(part.type ?? fallbackType ?? "part")
  if (type === "redacted_thinking") {
    return {
      kind: "reasoning",
      at,
      text: String(part.text ?? ""),
      protected: true,
      protectedReason: "Protected reasoning (redacted_thinking)",
    }
  }
  if (type === "reasoning" || type === "text") {
    const protectedReason = type === "reasoning" ? detectProtectedReasoning(part, fallbackType) : null
    const block: Block = {
      kind: type,
      at,
      text: String(part.text ?? ""),
    }
    if (protectedReason) {
      block.protected = true
      block.protectedReason = protectedReason
    }
    return block
  }
  if (type === "tool") {
    const state = part.state as Record<string, unknown> | undefined
    const output = state?.content ?? state?.output
    return {
      kind: "tool",
      at,
      text: "",
      name: String(part.name ?? "tool"),
      summary: summarize(state?.input),
      size: output === undefined || !sizes ? 0 : JSON.stringify(output).length,
    }
  }
  return {
    kind: "raw",
    at,
    text: "",
    name: type || "part",
  }
}

function isEditablePartType(type: string): boolean {
  return type === "reasoning" || type === "text" || type === "tool" || type === "redacted_thinking"
}

function parseMessage(db: DatabaseLike, row: RawMessageRow, pageBlocks?: Block[]): Loaded {
  if (row.type !== "user" && row.type !== "assistant") {
    throw new Error(`not an editable message: ${row.type}`)
  }
  const data = JSON.parse(row.data) as Record<string, unknown>
  if (row.type === "user") {
    const text = String(data.text ?? "")
    return { id: row.id, kind: "user", text, blocks: [{ kind: "text", at: 0, text }] }
  }

  const blocks = pageBlocks ?? readPartRows(db, row.id).map((part) =>
    partToBlock(JSON.parse(part.data), part.ordinal, true, part.type),
  )
  if (blocks.length > 0) {
    return { id: row.id, kind: "assistant", text: "", blocks }
  }

  const content = Array.isArray(data.content) ? (data.content as Array<Record<string, unknown>>) : []
  const sizes = pageBlocks === undefined
  return { id: row.id, kind: "assistant", text: "", blocks: content.map((part, i) => partToBlock(part, i, sizes)) }
}

function pageParts(db: DatabaseLike, sessionId: string, rows: RawMessageRow[]) {
  const ids = rows.filter((row) => row.type === "assistant").map((row) => row.id)
  const byMessage = new Map<string, Block[] | null>()
  if (!ids.length || !hasSessionPartTable(db)) return byMessage

  // Tool outputs can dwarf the visible page. Only the name and input are used in previews.
  const parts = db.prepare(`
    SELECT message_id, ordinal, type,
      CASE WHEN type = 'tool' AND json_valid(data) THEN
        CASE WHEN coalesce(json_extract(data, '$.type'), 'tool') = 'tool'
          THEN json_extract(data, '$.name', '$.state.input') ELSE data END
      ELSE data END AS data
    FROM session_part WHERE session_id = ? AND message_id IN (${ids.map(() => "?").join(",")})
    ORDER BY message_id, ordinal
  `).iterate(sessionId, ...ids) as Iterable<Pick<RawPartRow, "message_id" | "ordinal" | "type" | "data">>
  for (const row of parts) {
    const blocks = byMessage.get(row.message_id)
    if (blocks === null) continue
    try {
      const value = JSON.parse(row.data)
      const part = row.type === "tool" && Array.isArray(value) ? { name: value[0], state: { input: value[1] } } : value
      const block = partToBlock(part, row.ordinal, false, row.type)
      if (blocks) blocks.push(block)
      else byMessage.set(row.message_id, [block])
    } catch {
      byMessage.set(row.message_id, null)
    }
  }
  return byMessage
}

/**
 * Loads one page of a session, newest page first, returning messages in ascending `seq` order.
 * Uses `LIMIT safeLimit + 1` so `hasMore` is exact with no off-by-one bug.
 */
export function listSession(
  sessionId: string,
  limit = 30,
  beforeSeq = Number.MAX_SAFE_INTEGER,
): SessionWindow {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)))
  return withDatabase((db) => {
    // Pin both SELECTs to one read snapshot while the host is streaming.
    db.exec("BEGIN")
    const rows = db
      .prepare(
        "SELECT id, session_id, type, seq, time_created, time_updated, data " +
          "FROM session_message " +
          "WHERE session_id = ? AND type IN ('user', 'assistant') AND seq < ? " +
          "ORDER BY seq DESC LIMIT ?",
      )
      .all(sessionId, beforeSeq, safeLimit + 1) as RawMessageRow[]

    const hasMore = rows.length > safeLimit
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows
    pageRows.reverse()
    const nextCursor = pageRows.length > 0 ? pageRows[0].seq : null
    const parts = pageParts(db, sessionId, pageRows)
    db.exec("COMMIT")

    const messages: SessionMessage[] = []
    for (const row of pageRows) {
      try {
        const blocks = parts.get(row.id)
        if (blocks === null) continue
        const parsed = parseMessage(db, row, blocks ?? [])
        messages.push({
          id: parsed.id,
          type: parsed.kind,
          seq: row.seq,
          text: parsed.text,
          blocks: parsed.blocks,
        })
      } catch {
        /* skip rows this editor cannot represent */
      }
    }
    return { messages, hasMore, nextCursor }
  })
}

export function load(id: string): Loaded {
  return withDatabase((db) => parseMessage(db, readFullRow(db, id)))
}

function rewritePartsTable(db: DatabaseLike, messageId: string, rows: RawPartRow[]): void {
  db.prepare("DELETE FROM session_part WHERE message_id = ?").run(messageId)
  const insertPart = db.prepare(
    "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
  rows.forEach((row, ordinal) => {
    insertPart.run(
      row.message_id,
      row.session_id,
      ordinal,
      row.type,
      row.call_id,
      row.time_created,
      row.time_updated,
      row.data,
    )
  })
}

/**
 * Saves edited blocks for a single message inside a `BEGIN IMMEDIATE` transaction,
 * capturing the pre-edit rows for Undo before applying the changes.
 * Protected encrypted reasoning blocks are kept untouched unless `options.allowProtected` is true.
 */
export function save(
  id: string,
  text: string,
  blocks: Block[],
  options?: { allowProtected?: boolean },
): Loaded {
  const allowProtected = Boolean(options?.allowProtected)
  return withDatabase((db) => {
    withImmediateTransaction(
      db,
      (capture) => {
        const row = readFullRow(db, id)
        if (row.type !== "user" && row.type !== "assistant") {
          throw new Error(`not an editable message: ${row.type}`)
        }
        const partRows = readPartRows(db, id)
        const now = Date.now()
        const opId = createOpId()

        capture({
          version: 1,
          opId,
          sessionId: row.session_id,
          op: "save",
          summary: `Edit message ${row.id}`,
          createdAt: now,
          messages: [row],
          parts: partRows,
        })

        const data = JSON.parse(row.data) as Record<string, unknown>

        if (row.type === "user") {
          data.text = text
          const metadata = (data.metadata as Record<string, unknown> | undefined) ?? {}
          metadata.displayText = text
          data.metadata = metadata
          db.prepare("UPDATE session_message SET data = ?, time_updated = ? WHERE id = ?").run(
            JSON.stringify(data),
            now,
            id,
          )
          return
        }

        const byAt = new Map<number, Block>()
        blocks.forEach((block, position) => {
          byAt.set(typeof block.at === "number" ? block.at : position, block)
        })

        if (partRows.length > 0) {
          const nextParts: RawPartRow[] = []
          for (const partRow of partRows) {
            const part = JSON.parse(partRow.data) as Record<string, unknown>
            const partType = String(part.type ?? partRow.type)
            const protectedReason = detectProtectedReasoning(part, partRow.type)
            const incoming = byAt.get(partRow.ordinal)

            if (!incoming) {
              if (protectedReason && !allowProtected) {
                nextParts.push(partRow)
                continue
              }
              if (!isEditablePartType(partType)) {
                nextParts.push(partRow)
              }
              continue
            }

            if (protectedReason && !allowProtected) {
              nextParts.push(partRow)
              continue
            }

            if ((partType === "reasoning" || partType === "text") && String(part.text ?? "") !== incoming.text) {
              part.text = incoming.text
              nextParts.push({
                ...partRow,
                time_updated: now,
                data: JSON.stringify(part),
              })
            } else {
              nextParts.push(partRow)
            }
          }

          rewritePartsTable(db, id, nextParts)
          db.prepare("UPDATE session_message SET time_updated = ? WHERE id = ?").run(now, id)
          return
        }

        const content = Array.isArray(data.content) ? (data.content as Array<Record<string, unknown>>) : []
        const nextContent: Array<Record<string, unknown>> = []
        content.forEach((part, index) => {
          const partType = String(part.type ?? "")
          const protectedReason = detectProtectedReasoning(part)
          const incoming = byAt.get(index)

          if (!incoming) {
            if (protectedReason && !allowProtected) {
              nextContent.push(part)
              return
            }
            if (!isEditablePartType(partType)) {
              nextContent.push(part)
            }
            return
          }

          if (protectedReason && !allowProtected) {
            nextContent.push(part)
            return
          }

          if (partType === "reasoning" || partType === "text") {
            part.text = incoming.text
          }
          nextContent.push(part)
        })

        data.content = nextContent
        db.prepare("UPDATE session_message SET data = ?, time_updated = ? WHERE id = ?").run(
          JSON.stringify(data),
          now,
          id,
        )
      },
    )

    return parseMessage(db, readFullRow(db, id))
  })
}

function findProtectedReasonInMessage(row: RawMessageRow, partRows: RawPartRow[]): string | null {
  if (row.type !== "assistant") return null
  if (partRows.length > 0) {
    for (const partRow of partRows) {
      try {
        const part = JSON.parse(partRow.data) as Record<string, unknown>
        const reason = detectProtectedReasoning(part, partRow.type)
        if (reason) return reason
      } catch {
        /* ignore malformed part */
      }
    }
    return null
  }
  try {
    const data = JSON.parse(row.data) as { content?: Array<Record<string, unknown>> }
    const content = Array.isArray(data.content) ? data.content : []
    for (const part of content) {
      if (!part || typeof part !== "object") continue
      const reason = detectProtectedReasoning(part)
      if (reason) return reason
    }
  } catch {
    /* ignore malformed message */
  }
  return null
}

/**
 * Deletes a single message (and its `session_part` rows) atomically with an Undo snapshot.
 * Refuses to delete messages containing protected encrypted reasoning unless `allowProtected` is true.
 */
export function remove(id: string, options?: { allowProtected?: boolean }): boolean {
  const allowProtected = Boolean(options?.allowProtected)
  return withDatabase((db) => {
    withImmediateTransaction(
      db,
      (capture) => {
        const row = readFullRow(db, id)
        const partRows = readPartRows(db, id)
        if (!allowProtected) {
          const protectedReason = findProtectedReasonInMessage(row, partRows)
          if (protectedReason) {
            throw new Error(
              `protected encrypted reasoning block cannot be deleted (${protectedReason}); remove is refused by default`,
            )
          }
        }
        const now = Date.now()
        const opId = createOpId()

        capture({
          version: 1,
          opId,
          sessionId: row.session_id,
          op: "remove",
          summary: `Delete message ${row.id}`,
          createdAt: now,
          messages: [row],
          parts: partRows,
        })

        if (hasSessionPartTable(db)) {
          db.prepare("DELETE FROM session_part WHERE message_id = ?").run(id)
        }
        db.prepare("DELETE FROM session_message WHERE id = ?").run(id)
      },
    )
    return true
  })
}

/**
 * Deletes multiple blocks across one or more messages in a single `BEGIN IMMEDIATE`
 * transaction, creating ONE atomic Undo snapshot so a single Undo restores the entire batch.
 * Protected encrypted reasoning blocks are skipped unless `options.allowProtected` is true.
 */
export function batchDelete(
  sessionId: string,
  items: readonly BatchDeleteItem[],
  options?: { allowProtected?: boolean },
): BatchDeleteResult {
  const allowProtected = Boolean(options?.allowProtected)
  const grouped = new Map<string, Set<number>>()
  for (const item of items) {
    if (!item?.id || !Array.isArray(item.ats) || item.ats.length === 0) continue
    const set = grouped.get(item.id) ?? new Set<number>()
    for (const at of item.ats) {
      if (typeof at === "number" && Number.isFinite(at)) set.add(at)
    }
    if (set.size > 0) grouped.set(item.id, set)
  }

  if (grouped.size === 0) {
    return { deletedMessages: 0, deletedBlocks: 0, skippedProtected: 0, opId: null }
  }

  return withDatabase((db) => {
    let result: BatchDeleteResult = {
      deletedMessages: 0,
      deletedBlocks: 0,
      skippedProtected: 0,
      opId: null,
    }

    withImmediateTransaction(
      db,
      (capture) => {
        const partsTableExists = hasSessionPartTable(db)
        const now = Date.now()
        const affectedMessages: RawMessageRow[] = []
        const affectedParts: RawPartRow[] = []
        const plans: Array<
          | { action: "deleteMessage"; id: string }
          | { action: "updateParts"; id: string; nextParts: RawPartRow[] }
          | { action: "updateContent"; id: string; nextData: string }
        > = []

        let deletedMessages = 0
        let deletedBlocks = 0
        let skippedProtected = 0

        for (const [messageId, targetAts] of grouped) {
          const row = db
            .prepare(
              "SELECT id, session_id, type, seq, time_created, time_updated, data " +
                "FROM session_message WHERE id = ?",
            )
            .get(messageId) as RawMessageRow | undefined
          if (!row || row.session_id !== sessionId) continue
          if (row.type !== "user" && row.type !== "assistant") continue

          const partRows = partsTableExists ? readPartRows(db, messageId) : []

          if (row.type === "user") {
            if (!targetAts.has(0)) continue
            affectedMessages.push(row)
            affectedParts.push(...partRows)
            plans.push({ action: "deleteMessage", id: messageId })
            deletedMessages += 1
            deletedBlocks += 1
            continue
          }

          if (partRows.length > 0) {
            const nextParts: RawPartRow[] = []
            let removedHere = 0
            for (const partRow of partRows) {
              const part = JSON.parse(partRow.data) as Record<string, unknown>
              const partType = String(part.type ?? partRow.type)
              if (!targetAts.has(partRow.ordinal)) {
                nextParts.push(partRow)
                continue
              }
              if (detectProtectedReasoning(part, partRow.type) && !allowProtected) {
                skippedProtected += 1
                nextParts.push(partRow)
                continue
              }
              if (!isEditablePartType(partType)) {
                nextParts.push(partRow)
                continue
              }
              removedHere += 1
            }

            if (removedHere === 0) continue
            affectedMessages.push(row)
            affectedParts.push(...partRows)
            deletedBlocks += removedHere
            if (nextParts.length === 0) {
              plans.push({ action: "deleteMessage", id: messageId })
              deletedMessages += 1
            } else {
              plans.push({ action: "updateParts", id: messageId, nextParts })
            }
            continue
          }

          const data = JSON.parse(row.data) as Record<string, unknown>
          const content = Array.isArray(data.content) ? (data.content as Array<Record<string, unknown>>) : []
          const nextContent: Array<Record<string, unknown>> = []
          let removedHere = 0
          content.forEach((part, index) => {
            const partType = String(part.type ?? "")
            if (!targetAts.has(index)) {
              nextContent.push(part)
              return
            }
            if (detectProtectedReasoning(part) && !allowProtected) {
              skippedProtected += 1
              nextContent.push(part)
              return
            }
            if (!isEditablePartType(partType)) {
              nextContent.push(part)
              return
            }
            removedHere += 1
          })

          if (removedHere === 0) continue
          affectedMessages.push(row)
          affectedParts.push(...partRows)
          deletedBlocks += removedHere
          if (nextContent.length === 0) {
            plans.push({ action: "deleteMessage", id: messageId })
            deletedMessages += 1
          } else {
            data.content = nextContent
            plans.push({ action: "updateContent", id: messageId, nextData: JSON.stringify(data) })
          }
        }

        if (plans.length === 0) {
          result = { deletedMessages: 0, deletedBlocks: 0, skippedProtected, opId: null }
          return
        }

        const opId = createOpId()
        const summary = `Delete ${deletedBlocks} block${deletedBlocks === 1 ? "" : "s"}`
        const detail = deletedMessages ? ` (${deletedMessages} whole message${deletedMessages === 1 ? "" : "s"})` : ""
        capture({
          version: 1,
          opId,
          sessionId,
          op: "batchDelete",
          summary: summary + detail,
          createdAt: now,
          messages: affectedMessages,
          parts: affectedParts,
        })

        for (const plan of plans) {
          if (plan.action === "deleteMessage") {
            if (partsTableExists) {
              db.prepare("DELETE FROM session_part WHERE message_id = ?").run(plan.id)
            }
            db.prepare("DELETE FROM session_message WHERE id = ?").run(plan.id)
          } else if (plan.action === "updateParts") {
            rewritePartsTable(db, plan.id, plan.nextParts)
            db.prepare("UPDATE session_message SET time_updated = ? WHERE id = ?").run(now, plan.id)
          } else {
            db.prepare("UPDATE session_message SET data = ?, time_updated = ? WHERE id = ?").run(
              plan.nextData,
              now,
              plan.id,
            )
          }
        }

        result = { deletedMessages, deletedBlocks, skippedProtected, opId }
      },
    )

    return result
  })
}

type ToolHit = { id: string; at: number }

function embeddedParts(data: string): Array<Record<string, unknown>> {
  try {
    const content = JSON.parse(data)?.content
    return Array.isArray(content) ? content : []
  } catch {
    return []
  }
}

/** Resolve each group in one read snapshot. An explicit call_id wins over any embedded alias. */
export function toolByCallIds(sessionId: string, callIds: readonly string[]): Array<ToolHit | null> {
  const pending = new Set(callIds.filter(Boolean))
  if (!sessionId || !pending.size) return callIds.map(() => null)
  return withDatabase((db) => {
    db.exec("BEGIN")
    const found = new Map<string, ToolHit>()
    const record = (key: string, id: string, at: number) => {
      if (pending.delete(key)) found.set(key, { id, at })
    }
    const partsTableExists = hasSessionPartTable(db)
    if (partsTableExists) {
      const exact = db.prepare(
        "SELECT message_id, ordinal, call_id FROM session_part WHERE session_id = ? AND type = 'tool' " +
          "AND call_id IN (SELECT value FROM json_each(?))",
      ).iterate(sessionId, JSON.stringify([...pending])) as Iterable<Pick<RawPartRow, "message_id" | "ordinal" | "call_id">>
      for (const row of exact) {
        if (row.call_id) record(row.call_id, row.message_id, row.ordinal)
        if (!pending.size) break
      }
      if (pending.size) {
        const aliases = db.prepare(`
          SELECT message_id, ordinal, CASE WHEN json_valid(data)
            THEN coalesce(json_extract(data, '$.id'), json_extract(data, '$.callID')) END AS alias
          FROM session_part WHERE session_id = ? AND type = 'tool'
        `).iterate(sessionId) as Iterable<{ message_id: string; ordinal: number; alias: unknown }>
        for (const row of aliases) {
          record(String(row.alias ?? ""), row.message_id, row.ordinal)
          if (!pending.size) break
        }
      }
    }
    if (pending.size) {
      const legacyOnly = partsTableExists
        ? "AND NOT EXISTS (SELECT 1 FROM session_part p WHERE p.message_id = m.id AND p.session_id = m.session_id)"
        : ""
      const legacy = db.prepare(`
        SELECT id, data FROM session_message m WHERE session_id = ? AND type = 'assistant' ${legacyOnly} ORDER BY seq
      `).iterate(sessionId) as Iterable<{ id: string; data: string }>
      for (const row of legacy) {
        for (const [at, part] of embeddedParts(row.data).entries()) {
          if (part?.type === "tool") record(String(part.id ?? part.callID ?? ""), row.id, at)
        }
        if (!pending.size) break
      }
    }
    db.exec("COMMIT")
    return callIds.map((key) => found.get(key) ?? null)
  })
}

export function toolByCallId(sessionId: string, callId: string): ToolHit | null {
  return toolByCallIds(sessionId, [callId])[0]
}

/**
 * Finds the n-th same-named tool call in one turn (across both `session_part`
 * and legacy embedded `data.content[]`).
 */
export function toolInTurn(
  userMessageId: string,
  name: string,
  ordinal: number,
): { id: string; at: number } | null {
  if (!userMessageId || !name) return null
  const needle = name.toLowerCase()
  return withDatabase((db) => {
    const row = db
      .prepare("SELECT id, type, session_id, seq FROM session_message WHERE id = ?")
      .get(userMessageId) as { id: string; type: string; session_id: string; seq: number } | undefined
    if (!row) return null

    let anchor = row
    if (row.type !== "user") {
      const up = db
        .prepare(
          "SELECT id, type, session_id, seq FROM session_message " +
            "WHERE session_id = ? AND seq < ? AND type = 'user' ORDER BY seq DESC LIMIT 1",
        )
        .get(row.session_id, row.seq) as
        | { id: string; type: string; session_id: string; seq: number }
        | undefined
      if (!up) return null
      anchor = up
    }

    const next = db
      .prepare(
        "SELECT seq FROM session_message WHERE session_id = ? AND seq > ? AND type = 'user' ORDER BY seq LIMIT 1",
      )
      .get(anchor.session_id, anchor.seq) as { seq: number } | undefined
    const end = next?.seq ?? Number.MAX_SAFE_INTEGER

    const hasParts = hasSessionPartTable(db)
    // Join all part types: even a message with only text parts must mask stale embedded data.
    const projection = hasParts
      ? `p.ordinal, CASE WHEN p.ordinal IS NULL THEN m.data END AS legacy,
          CASE WHEN p.type = 'tool' AND json_valid(p.data) THEN json_extract(p.data, '$.name') END AS name`
      : "NULL AS ordinal, m.data AS legacy, NULL AS name"
    const join = hasParts ? "LEFT JOIN session_part p ON p.message_id = m.id AND p.session_id = m.session_id" : ""
    const assistantRows = db.prepare(`
      SELECT m.id, ${projection} FROM session_message m ${join}
      WHERE m.session_id = ? AND m.seq > ? AND m.seq < ? AND m.type = 'assistant'
      ORDER BY m.seq ${hasParts ? ", p.ordinal" : ""}
    `).iterate(anchor.session_id, anchor.seq, end) as Iterable<{
      id: string; ordinal: number | null; legacy: string; name: string | null
    }>

    let seen = 0
    for (const assistant of assistantRows) {
      if (assistant.ordinal !== null) {
        if (String(assistant.name ?? "").toLowerCase() === needle && seen++ === ordinal) {
          return { id: assistant.id, at: assistant.ordinal }
        }
        continue
      }
      for (const [index, part] of embeddedParts(assistant.legacy).entries()) {
        if (part?.type !== "tool") continue
        if (String(part.name ?? "").toLowerCase() !== needle) continue
        if (seen === ordinal) return { id: assistant.id, at: index }
        seen += 1
      }
    }
    return null
  })
}

function newId(): string {
  const stamp = Date.now().toString(16).padStart(11, "0")
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
  let tail = ""
  const crypto = require("node:crypto") as { randomBytes: (n: number) => Uint8Array }
  const bytes = crypto.randomBytes(22)
  for (let i = 0; i < 22; i += 1) {
    tail += alphabet[bytes[i] % alphabet.length]
  }
  return `msg_${stamp}001${tail}`
}

/**
 * Inserts a new `user` or `assistant` message immediately after `afterId`.
 *
 * - Runs completely inside `BEGIN IMMEDIATE` (including the anchor lookup) to
 *   prevent seq-shift races.
 * - Automatically writes to `session_part` when inserting an `assistant` message
 *   into a 2.4.3+ session, or embedded `data.content` for legacy V2 sessions.
 * - Initializes missing `event_sequence` rows using `COALESCE(MAX(seq), 0)`.
 * - Records an atomic Undo snapshot containing the inserted id, shifted rows,
 *   and prior `event_sequence` state.
 */
export function insert(
  afterId: string,
  text: string,
  kind: "user" | "assistant" = "user",
): Loaded {
  return withDatabase((db) => {
    let insertedId = ""

    withImmediateTransaction(
      db,
      (capture) => {
        const anchor = db
          .prepare("SELECT id, session_id, seq FROM session_message WHERE id = ?")
          .get(afterId) as { id: string; session_id: string; seq: number } | undefined
        if (!anchor) throw new Error(`no such message: ${afterId}`)

        const now = Date.now()
        const id = newId()
        insertedId = id
        const useParts = kind === "assistant" && isSessionPartMode(db, anchor.session_id)

        let data: Record<string, unknown>
        if (kind === "user") {
          const template = db
            .prepare(
              "SELECT data FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq DESC LIMIT 1",
            )
            .get(anchor.session_id) as { data: string } | undefined
          const base = template
            ? (JSON.parse(template.data) as Record<string, unknown>)
            : ({ metadata: {}, time: {}, text: "", files: [], agents: [] } as Record<string, unknown>)
          base.text = text
          base.time = { created: now }
          base.files = []
          base.agents = []
          const metadata = (base.metadata as Record<string, unknown> | undefined) ?? {}
          metadata.displayText = text
          metadata.comments = []
          metadata.attachments = []
          base.metadata = metadata
          data = base
        } else {
          const template = db
            .prepare(
              "SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq DESC LIMIT 1",
            )
            .get(anchor.session_id) as { data: string } | undefined
          const base = template
            ? (JSON.parse(template.data) as Record<string, unknown>)
            : ({ time: {}, agent: "build", model: {}, content: [], finish: "stop" } as Record<string, unknown>)
          data = {
            time: { created: now, streamed: now, completed: now },
            agent: base.agent ?? "build",
            model: base.model ?? {},
            content: useParts ? [] : [{ type: "text", text }],
            finish: "stop",
            rawFinish: "stop",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }
        }

        const seq = anchor.seq + 1
        const tail = db
          .prepare("SELECT id, seq FROM session_message WHERE session_id = ? AND seq >= ? ORDER BY seq DESC")
          .all(anchor.session_id, seq) as Array<{ id: string; seq: number }>

        const shiftedRows: ShiftedRow[] = tail.map((row) => ({
          id: row.id,
          oldSeq: row.seq,
          newSeq: row.seq + 1,
        }))

        const maxBeforeRow = db
          .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM session_message WHERE session_id = ?")
          .get(anchor.session_id) as { max_seq?: number } | undefined
        const maxSeqBefore = Number(maxBeforeRow?.max_seq ?? 0)

        const evRow = db
          .prepare("SELECT seq, owner_id FROM event_sequence WHERE aggregate_id = ?")
          .get(anchor.session_id) as { seq: number; owner_id: string | null } | undefined
        const eventSequenceBefore: EventSequenceBefore = evRow
          ? { existed: true, seq: evRow.seq, owner_id: evRow.owner_id }
          : { existed: false }

        const opId = createOpId()
        capture({
          version: 1,
          opId,
          sessionId: anchor.session_id,
          op: "insert",
          summary: `Insert ${kind} message ${id}`,
          createdAt: now,
          messages: [],
          parts: [],
          insertedMessageId: id,
          shiftedRows,
          maxSeqBefore,
          eventSequenceBefore,
        })

        const bump = db.prepare("UPDATE session_message SET seq = seq + 1 WHERE id = ?")
        for (const row of tail) bump.run(row.id)

        db.prepare(
          "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(id, anchor.session_id, kind, seq, now, now, JSON.stringify(data))

        if (useParts) {
          db.prepare(
            "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          ).run(id, anchor.session_id, 0, "text", null, now, now, JSON.stringify({ type: "text", text }))
        }

        if (evRow) {
          db.prepare("UPDATE event_sequence SET seq = seq + 1 WHERE aggregate_id = ?").run(anchor.session_id)
        } else {
          const maxRow = db
            .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM session_message WHERE session_id = ?")
            .get(anchor.session_id) as { max_seq?: number } | undefined
          const maxSeq = Number(maxRow?.max_seq ?? seq)
          db.prepare("INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, ?)").run(
            anchor.session_id,
            maxSeq,
          )
        }
      },
    )

    return parseMessage(db, readFullRow(db, insertedId))
  })
}

/**
 * Atomically undoes the latest operation for `sessionId`, restoring exact rows
 * in `session_message`, `session_part`, and `event_sequence`.
 */
export function undo(sessionId: string): UndoResult {
  const latest = withDatabase((db) =>
    withImmediateTransaction(db, () => {
      const entry = readLatestUndoSnapshot(sessionId)
      if (!entry) return null
      const { snapshot } = entry
      if (hasUndoConflict(db, snapshot)) return "conflict" as const
      const partsTableExists = hasSessionPartTable(db)

      if (snapshot.op === "insert") {
        if (snapshot.insertedMessageId) {
          if (partsTableExists) {
            db.prepare("DELETE FROM session_part WHERE message_id = ?").run(snapshot.insertedMessageId)
          }
          db.prepare("DELETE FROM session_message WHERE id = ?").run(snapshot.insertedMessageId)
        }

        // Restore shifted rows in ascending oldSeq order so each row moves into
        // the vacated slot without colliding on UNIQUE(session_id, seq).
        const shifted = [...(snapshot.shiftedRows ?? [])].sort((a, b) => a.oldSeq - b.oldSeq)
        const restoreSeq = db.prepare("UPDATE session_message SET seq = ? WHERE id = ?")
        for (const item of shifted) {
          restoreSeq.run(item.oldSeq, item.id)
        }

        const maxRow = db
          .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM session_message WHERE session_id = ?")
          .get(snapshot.sessionId) as { max_seq?: number } | undefined
        const curMaxSeq = Number(maxRow?.max_seq ?? 0)
        const curEv = db
          .prepare("SELECT seq, owner_id FROM event_sequence WHERE aggregate_id = ?")
          .get(snapshot.sessionId) as { seq: number; owner_id: string | null } | undefined

        const evBefore = snapshot.eventSequenceBefore
        const prevSeq = evBefore?.existed ? Number(evBefore.seq ?? 0) : 0
        const baselineMaxSeq = snapshot.maxSeqBefore ?? prevSeq
        const hasNewerExternalMessages = curMaxSeq > baselineMaxSeq

        // If newer messages were appended after insert, keep the monotonic high-watermark.
        if (hasNewerExternalMessages || (evBefore?.existed && curMaxSeq > prevSeq)) {
          const safeSeq = Math.max(curMaxSeq, Number(curEv?.seq ?? 0), prevSeq)
          const keepOwner = curEv?.owner_id ?? evBefore?.owner_id ?? null
          db.prepare(
            "INSERT INTO event_sequence (aggregate_id, seq, owner_id) VALUES (?, ?, ?) " +
              "ON CONFLICT(aggregate_id) DO UPDATE SET seq = excluded.seq, owner_id = excluded.owner_id",
          ).run(snapshot.sessionId, safeSeq, keepOwner)
        } else if (evBefore?.existed) {
          db.prepare(
            "INSERT INTO event_sequence (aggregate_id, seq, owner_id) VALUES (?, ?, ?) " +
              "ON CONFLICT(aggregate_id) DO UPDATE SET seq = excluded.seq, owner_id = excluded.owner_id",
          ).run(snapshot.sessionId, Math.max(curMaxSeq, prevSeq), evBefore.owner_id ?? null)
        } else {
          db.prepare("DELETE FROM event_sequence WHERE aggregate_id = ?").run(snapshot.sessionId)
        }
        return entry
      }

      // Restore messages for `save`, `remove`, or `batchDelete`.
      const upsertMessage = db.prepare(
        "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET " +
          "session_id = excluded.session_id, type = excluded.type, seq = excluded.seq, " +
          "time_created = excluded.time_created, time_updated = excluded.time_updated, data = excluded.data",
      )
      for (const msg of snapshot.messages) {
        upsertMessage.run(
          msg.id,
          msg.session_id,
          msg.type,
          msg.seq,
          msg.time_created,
          msg.time_updated,
          msg.data,
        )
      }

      if (partsTableExists) {
        const clearParts = db.prepare("DELETE FROM session_part WHERE message_id = ?")
        for (const msg of snapshot.messages) {
          clearParts.run(msg.id)
        }
        const insertPart = db.prepare(
          "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        for (const part of snapshot.parts) {
          insertPart.run(
            part.message_id,
            part.session_id,
            part.ordinal,
            part.type,
            part.call_id,
            part.time_created,
            part.time_updated,
            part.data,
          )
        }
      }
      return entry
    }),
  )
  if (!latest) return { ok: false, remaining: 0, message: "Nothing to undo" }
  if (latest === "conflict") {
    return {
      ok: false,
      remaining: listUndoSnapshots(sessionId).length,
      message: "Undo conflict: message content or position changed. Current data and the snapshot were preserved.",
    }
  }
  const { filePath, snapshot } = latest
  deleteUndoSnapshot(filePath)
  const remaining = listUndoSnapshots(sessionId).length
  return {
    ok: true,
    opId: snapshot.opId,
    op: snapshot.op,
    summary: snapshot.summary,
    restoredMessages: snapshot.messages.length,
    restoredParts: snapshot.parts.length,
    remaining,
    message: `Undone: ${snapshot.summary}`,
  }
}

/** Returns undo snapshot metadata for `sessionId` (count + newest-first summary list). */
export function listUndo(sessionId: string): UndoListResult {
  const entries = listUndoSnapshots(sessionId)
  return { count: entries.length, entries }
}
