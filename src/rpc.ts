import { Rpc } from "@opencode/plugin"

const blockSchema = {
  type: "object",
  properties: {
    kind: { type: "string" },
    at: { type: "number" },
    text: { type: "string" },
    name: { type: "string" },
    summary: { type: "string" },
    size: { type: "number" },
    protected: { type: "boolean" },
    protectedReason: { type: "string" },
  },
  required: ["kind", "at", "text"],
  additionalProperties: false,
} as const

const batchDeleteItemSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    ats: { type: "array", items: { type: "number" } },
  },
  required: ["id", "ats"],
  additionalProperties: false,
} as const

const jsonPayloadOutput = {
  type: "object",
  properties: {
    json: { type: "string" },
  },
  required: ["json"],
  additionalProperties: false,
} as const

export const ContextEditorRpc = Rpc.define({
  id: "context-editor",
  methods: {
    session: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          limit: { type: "number" },
          before: { type: "number" },
        },
        required: ["id", "limit", "before"],
        additionalProperties: false,
      },
      output: jsonPayloadOutput,
    },
    load: {
      input: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      output: jsonPayloadOutput,
    },
    save: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          text: { type: "string" },
          blocks: { type: "array", items: blockSchema },
          allowProtected: { type: "boolean" },
        },
        required: ["id", "text", "blocks"],
        additionalProperties: false,
      },
      output: jsonPayloadOutput,
    },
    remove: {
      input: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { removed: { type: "boolean" } },
        required: ["removed"],
        additionalProperties: false,
      },
    },
    batchDelete: {
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          items: { type: "array", items: batchDeleteItemSchema },
          allowProtected: { type: "boolean" },
        },
        required: ["sessionId", "items"],
        additionalProperties: false,
      },
      output: jsonPayloadOutput,
    },
    insert: {
      input: {
        type: "object",
        properties: {
          after: { type: "string" },
          text: { type: "string" },
          kind: { type: "string", enum: ["user", "assistant"] },
        },
        required: ["after", "text", "kind"],
        additionalProperties: false,
      },
      output: jsonPayloadOutput,
    },
    toolInTurn: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          ordinal: { type: "number" },
        },
        required: ["id", "name", "ordinal"],
        additionalProperties: false,
      },
      output: jsonPayloadOutput,
    },
    toolByCallId: {
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          callId: { type: "string" },
        },
        required: ["sessionId", "callId"],
        additionalProperties: false,
      },
      output: jsonPayloadOutput,
    },
    toolByCallIds: {
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          callIds: { type: "array", items: { type: "string" } },
        },
        required: ["sessionId", "callIds"],
        additionalProperties: false,
      },
      output: jsonPayloadOutput,
    },
    undo: {
      input: {
        type: "object",
        properties: { sessionId: { type: "string" } },
        required: ["sessionId"],
        additionalProperties: false,
      },
      output: jsonPayloadOutput,
    },
    listUndo: {
      input: {
        type: "object",
        properties: { sessionId: { type: "string" } },
        required: ["sessionId"],
        additionalProperties: false,
      },
      output: jsonPayloadOutput,
    },
    readImage: {
      input: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { dataUri: { type: "string" } },
        required: ["dataUri"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
