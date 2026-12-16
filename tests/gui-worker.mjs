import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import vm from "node:vm"
import * as gui from "@opencode/plugin/gui"
import * as effect from "effect"

const require = createRequire(import.meta.url)
const source = fs.readFileSync(new URL("../dist/gui-experimental.cjs", import.meta.url), "utf8")

test("built GUI stays responsive while the worker waits for SQLite and drains writes on unload", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-worker-"))
  const dbPath = path.join(dir, "fixture.db")
  const db = new DatabaseSync(dbPath)
  let cleanup
  t.after(async () => {
    db.close()
    await cleanup?.()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  db.exec(`
    CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
      time_created INTEGER, time_updated INTEGER, data TEXT);
    INSERT INTO session_message VALUES('m','s','user',1,1,1,'{"text":"before"}');
    INSERT INTO session_message VALUES('a','s','assistant',2,1,1,'{"content":[{"type":"tool","id":"call_1"}]}');
  `)
  const exported = {}
  let main = false
  vm.runInNewContext(source, {
    exports: exported,
    require(id) {
      if (id === "@opencode/plugin/gui") return gui
      if (id === "effect") return effect
      assert.ok(main, `renderer requested ${id}`)
      return require(id)
    },
  })
  assert.equal(typeof exported.default.setup, "function")
  main = true
  const apis = new Map()
  const old = { OCE_DB_PATH: process.env.OCE_DB_PATH, OCE_UNDO_DIR: process.env.OCE_UNDO_DIR }
  process.env.OCE_DB_PATH = dbPath
  process.env.OCE_UNDO_DIR = path.join(dir, "undo")
  try {
    cleanup = exported.default.main({ provide: (token, api) => apis.set(token.id, api) })
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  const api = apis.get("context-editor.message")
  await assert.rejects(api.load("missing"), /no such message/)
  assert.deepEqual(JSON.parse(await api.toolbycallids({ sessionId: "s", callIds: ["call_1", "missing"] })), [
    { id: "a", at: 0 }, null,
  ])
  const image = path.join(dir, "image.png")
  fs.writeFileSync(image, Buffer.from("89504e470d0a1a0a", "hex"))
  assert.match(await apis.get("context-editor.image").read(image), /^data:image\/png;base64,/)

  db.exec("BEGIN IMMEDIATE")
  const save = api.save({ id: "m", text: "after", blocks: [] })
  const queued = api.load("m")
  // Only the main event loop can release the lock; synchronous writes would hit busy_timeout.
  const release = new Promise((resolve) => setTimeout(() => {
    db.exec("ROLLBACK")
    resolve()
  }, 100))
  const [saved, loaded] = await Promise.all([save, queued, release])
  assert.equal(JSON.parse(saved).text, "after")
  assert.equal(JSON.parse(loaded).text, "after")
  const undo = api.undo("s")
  await cleanup()
  assert.equal(JSON.parse(await undo).ok, true)
  assert.equal(db.prepare("SELECT data FROM session_message WHERE id='m'").get().data, '{"text":"before"}')
  await assert.rejects(api.load("m"))
})
