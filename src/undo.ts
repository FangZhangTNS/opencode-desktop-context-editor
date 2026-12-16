// Row-level atomic Undo snapshot storage for opencode-desktop-context-editor.
//
// Each mutating operation (`save`, `remove`, `batchDelete`, `insert`) captures
// the exact pre-mutation rows from `session_message`, `session_part`, and
// `event_sequence`, writes the snapshot atomically via temp-file + rename, and
// lets `undo(sessionId)` roll back byte-for-byte in LIFO order.
//
// The index caches metadata only. Retention runs after commit and always
// keeps the newest snapshot, even when it alone exceeds the byte budget.
//
// All node:* built-ins are required lazily inside functions so this module can
// be safely bundled into dist/gui-experimental.cjs and evaluated in renderer.

declare const require: (id: string) => unknown

export type UndoOp = "save" | "remove" | "batchDelete" | "insert"

export type RawMessageRow = {
  id: string
  session_id: string
  type: string
  seq: number
  time_created: number
  time_updated: number
  data: string
}

export type RawPartRow = {
  message_id: string
  session_id: string
  ordinal: number
  type: string
  call_id: string | null
  time_created: number
  time_updated: number
  data: string
}

export type ShiftedRow = {
  id: string
  oldSeq: number
  newSeq: number
}

export type EventSequenceBefore = {
  existed: boolean
  seq?: number
  owner_id?: string | null
}

export type PostMutationStamp = {
  id: string
  timeUpdated: number | null
  digest: string
}

export type UndoSnapshot = {
  version: 1
  opId: string
  sessionId: string
  op: UndoOp
  summary: string
  createdAt: number
  messages: RawMessageRow[]
  parts: RawPartRow[]
  insertedMessageId?: string
  shiftedRows?: ShiftedRow[]
  maxSeqBefore?: number
  eventSequenceBefore?: EventSequenceBefore
  afterUpdated?: PostMutationStamp[]
}

export type UndoEntryMeta = {
  opId: string
  op: UndoOp
  summary: string
  createdAt: number
  bytes: number
}

type UndoIndexFile = {
  version: 1
  entries: UndoEntryMeta[]
}

export const DEFAULT_MAX_UNDO_ENTRIES = 30
export const DEFAULT_MAX_UNDO_BYTES = 50 * 1024 * 1024

const INDEX_FILE = "index.json"
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/
let lastOpStamp = 0

function nodeFs() {
  return require("node:fs") as {
    existsSync: (p: string) => boolean
    mkdirSync: (p: string, opts?: { recursive?: boolean }) => void
    readdirSync: (p: string) => string[]
    readFileSync: (p: string, enc: "utf8") => string
    writeFileSync: (p: string, data: string, enc: "utf8") => void
    renameSync: (oldPath: string, newPath: string) => void
    unlinkSync: (p: string) => void
  }
}

function nodeOs() {
  return require("node:os") as { homedir: () => string }
}

function nodePath() {
  return require("node:path") as {
    join: (...parts: string[]) => string
    resolve: (...parts: string[]) => string
    dirname: (p: string) => string
    basename: (p: string) => string
    sep: string
  }
}

function nodeCrypto() {
  return require("node:crypto") as {
    randomBytes: (size: number) => { toString: (enc: "hex") => string }
  }
}

function maxUndoEntries(): number {
  const raw = Number.parseInt(process.env.OCE_UNDO_MAX_ENTRIES ?? "", 10)
  return Number.isFinite(raw) && raw >= 1 ? raw : DEFAULT_MAX_UNDO_ENTRIES
}

function maxUndoBytes(): number {
  const raw = Number.parseInt(process.env.OCE_UNDO_MAX_BYTES ?? "", 10)
  return Number.isFinite(raw) && raw >= 1024 ? raw : DEFAULT_MAX_UNDO_BYTES
}

export function undoRootDir(): string {
  const override = process.env.OCE_UNDO_DIR
  if (override && override.trim()) return nodePath().resolve(override.trim())
  return nodePath().join(
    nodeOs().homedir(),
    ".config",
    "opencode",
    "plugin-data",
    "context-editor",
    "undo",
  )
}

function assertSafeSegment(value: string, label: string): string {
  const trimmed = String(value ?? "").trim()
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    !SAFE_SEGMENT.test(trimmed)
  ) {
    throw new Error(`invalid ${label}: ${value}`)
  }
  return trimmed
}

function resolveInside(baseDir: string, segment: string, label: string): string {
  const path = nodePath()
  const safe = assertSafeSegment(segment, label)
  const root = path.resolve(baseDir)
  const target = path.resolve(root, safe)
  if (!target.startsWith(root + path.sep)) {
    throw new Error(`path traversal blocked for ${label}: ${segment}`)
  }
  return target
}

export function sessionUndoDir(sessionId: string): string {
  return resolveInside(undoRootDir(), sessionId, "sessionId")
}

function writeFileAtomic(dir: string, fileName: string, content: string): string {
  const fs = nodeFs()
  const crypto = nodeCrypto()
  fs.mkdirSync(dir, { recursive: true })
  const finalPath = resolveInside(dir, fileName, "fileName")
  const tmpName = `${fileName}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
  const tmpPath = resolveInside(dir, tmpName, "tmpName")
  try {
    fs.writeFileSync(tmpPath, content, "utf8")
    fs.renameSync(tmpPath, finalPath)
    return finalPath
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      /* ignore cleanup error */
    }
    throw error
  }
}

function listSnapshotFilesInDir(dir: string): string[] {
  const fs = nodeFs()
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json") && name !== INDEX_FILE && !name.includes(".tmp."))
    .sort()
    .reverse()
}

function readIndexFile(dir: string): UndoEntryMeta[] | null {
  const fs = nodeFs()
  const indexPath = resolveInside(dir, INDEX_FILE, "indexFile")
  if (!fs.existsSync(indexPath)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8")) as Partial<UndoIndexFile>
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) return null
    for (const entry of parsed.entries) {
      if (!entry || typeof entry.opId !== "string" || typeof entry.op !== "string" ||
          typeof entry.summary !== "string" || !Number.isFinite(entry.createdAt) ||
          !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) return null
    }
    return parsed.entries
  } catch {
    return null
  }
}

function writeIndexFile(dir: string, entries: UndoEntryMeta[]): void {
  const payload: UndoIndexFile = { version: 1, entries }
  writeFileAtomic(dir, INDEX_FILE, JSON.stringify(payload))
}

function metadata(snapshot: UndoSnapshot, serialized: string): UndoEntryMeta {
  const { opId, op, summary, createdAt } = snapshot
  return { opId, op, summary, createdAt, bytes: Buffer.byteLength(serialized, "utf8") }
}

function readSnapshot(dir: string, file: string): { filePath: string; snapshot: UndoSnapshot; raw: string } {
  const filePath = resolveInside(dir, file, "snapshotFile")
  const raw = nodeFs().readFileSync(filePath, "utf8")
  const snapshot = JSON.parse(raw) as UndoSnapshot
  if (
    snapshot?.version !== 1 || `${snapshot.opId}.json` !== file || snapshot.sessionId !== nodePath().basename(dir) ||
    !["save", "remove", "batchDelete", "insert"].includes(snapshot.op) ||
    !Array.isArray(snapshot.messages) || !Array.isArray(snapshot.parts)
  ) {
    throw new Error(`Invalid undo snapshot: ${file}`)
  }
  return { filePath, snapshot, raw }
}

function readEntries(dir: string, files: string[], known: UndoEntryMeta[]): UndoEntryMeta[] {
  const cached = new Map(known.map((entry) => [`${entry.opId}.json`, entry]))
  const entries: UndoEntryMeta[] = []
  for (const file of files) {
    const existing = cached.get(file)
    if (existing) {
      entries.push(existing)
      continue
    }
    try {
      const { snapshot, raw } = readSnapshot(dir, file)
      entries.push(metadata(snapshot, raw))
    } catch {
      // Never offer undo past an unreadable operation.
      break
    }
  }
  return entries
}

function enforceRetention(dir: string, entries: UndoEntryMeta[]): UndoEntryMeta[] {
  const fs = nodeFs()
  const limitCount = maxUndoEntries()
  const limitBytes = maxUndoBytes()

  // Keep a contiguous prefix, including an oversized top entry. Delete oldest
  // first so a failed unlink cannot create a gap in the undo stack.
  let keep = 1
  let totalBytes = entries[0]?.bytes ?? 0
  while (keep < entries.length && keep < limitCount && totalBytes + entries[keep].bytes <= limitBytes) {
    totalBytes += entries[keep++].bytes
  }
  for (let i = entries.length - 1; i >= keep; i--) {
    try {
      fs.unlinkSync(resolveInside(dir, `${entries[i].opId}.json`, "snapshotFile"))
    } catch {
      return entries.slice(0, i + 1)
    }
  }
  return entries.slice(0, keep)
}

/** Generates a strictly monotonic, lexicographically sortable operation id. */
export function createOpId(): string {
  const now = Math.max(Date.now(), lastOpStamp + 1)
  lastOpStamp = now
  const stamp = String(now).padStart(13, "0")
  const rand = nodeCrypto().randomBytes(6).toString("hex")
  return `${stamp}_${rand}`
}

/** Write before COMMIT, but never evict committed history until COMMIT succeeds. */
export function writeUndoSnapshot(snapshot: UndoSnapshot) {
  const dir = sessionUndoDir(snapshot.sessionId)
  const serialized = JSON.stringify(snapshot)
  const entry = metadata(snapshot, serialized)
  const filePath = writeFileAtomic(dir, `${snapshot.opId}.json`, serialized)
  return { filePath, entry }
}

export function commitUndoSnapshot({ filePath, entry }: ReturnType<typeof writeUndoSnapshot>): void {
  try {
    const dir = nodePath().dirname(filePath)
    const files = listSnapshotFilesInDir(dir)
    if (files[0] !== `${entry.opId}.json`) return
    const entries = readEntries(dir, files, [...(readIndexFile(dir) ?? []), entry])
    writeIndexFile(dir, enforceRetention(dir, entries))
  } catch {
    // The snapshot is durable. Cache maintenance must not report a failed edit.
  }
}

/** Best-effort removal of a snapshot file and corresponding index entry. */
export function deleteUndoSnapshot(filePath: string): void {
  const fs = nodeFs()
  const path = nodePath()
  try {
    fs.unlinkSync(filePath)
  } catch {
    return
  }

  try {
    const dir = path.dirname(filePath)
    const file = path.basename(filePath)
    if (!file.endsWith(".json") || file === INDEX_FILE) return
    const opId = file.slice(0, -5)
    const cached = readIndexFile(dir)
    if (!cached) return
    const next = cached.filter((entry) => entry.opId !== opId)
    writeIndexFile(dir, next)
  } catch {
    /* ignore index update error */
  }
}

/** Lists available undo entries for `sessionId`, newest first, using `index.json` when valid. */
export function listUndoSnapshots(sessionId: string): UndoEntryMeta[] {
  const dir = sessionUndoDir(sessionId)
  const files = listSnapshotFilesInDir(dir)
  if (files.length === 0) return []

  const cached = readIndexFile(dir)
  if (cached && cached.length === files.length && cached.every((entry, i) => `${entry.opId}.json` === files[i])) {
    return cached
  }
  const entries = readEntries(dir, files, cached ?? [])
  try {
    writeIndexFile(dir, entries)
  } catch {
    /* read-only cache */
  }
  return entries
}

/** Reads the most recent undo snapshot for `sessionId`, or null if none exists. */
export function readLatestUndoSnapshot(
  sessionId: string,
): { filePath: string; snapshot: UndoSnapshot } | null {
  const dir = sessionUndoDir(sessionId)
  const [file] = listSnapshotFilesInDir(dir)
  if (!file) return null
  const { filePath, snapshot } = readSnapshot(dir, file)
  return { filePath, snapshot }
}
