import { Ipc } from "@opencode/plugin/gui"
import { Schema } from "effect"

// Reads a local image file after strict extension + magic-byte + size validation
// and returns it as a data URI. The renderer cannot touch the filesystem and
// file:// <img> is blocked by CSP, so every chat image goes through this call.
export const ImageRead = Ipc.define({
  id: "context-editor.image",
  methods: {
    read: { input: Schema.String, output: Schema.String },
  },
})

const MessageBlock = Schema.Struct({
  kind: Schema.String,
  at: Schema.Number,
  text: Schema.String,
  name: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Number),
  protected: Schema.optional(Schema.Boolean),
  protectedReason: Schema.optional(Schema.String),
})

const BatchDeleteItem = Schema.Struct({
  id: Schema.String,
  ats: Schema.Array(Schema.Number),
})

// Reads, edits, inserts, batch-deletes, and atomically undoes stored messages
// across both OpenCode 2.4.3 (session_part) and legacy V2 (session_message.data.content).
export const Message = Ipc.define({
  id: "context-editor.message",
  methods: {
    load: { input: Schema.String, output: Schema.String },
    save: {
      input: Schema.Struct({
        id: Schema.String,
        text: Schema.String,
        blocks: Schema.Array(MessageBlock),
        allowProtected: Schema.optional(Schema.Boolean),
      }),
      output: Schema.String,
    },
    remove: { input: Schema.String, output: Schema.Boolean },
    batchDelete: {
      input: Schema.Struct({
        sessionId: Schema.String,
        items: Schema.Array(BatchDeleteItem),
        allowProtected: Schema.optional(Schema.Boolean),
      }),
      output: Schema.String,
    },
    insert: {
      input: Schema.Struct({
        after: Schema.String,
        text: Schema.String,
        kind: Schema.Literals(["user", "assistant"]),
      }),
      output: Schema.String,
    },
    session: {
      input: Schema.Struct({
        id: Schema.String,
        limit: Schema.Number,
        before: Schema.Number,
      }),
      output: Schema.String,
    },
    toolinturn: {
      input: Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        ordinal: Schema.Number,
      }),
      output: Schema.String,
    },
    toolbycallid: {
      input: Schema.Struct({
        sessionId: Schema.String,
        callId: Schema.String,
      }),
      output: Schema.String,
    },
    toolbycallids: {
      input: Schema.Struct({ sessionId: Schema.String, callIds: Schema.Array(Schema.String) }),
      output: Schema.String,
    },
    undo: { input: Schema.String, output: Schema.String },
    listUndo: { input: Schema.String, output: Schema.String },
  },
})
