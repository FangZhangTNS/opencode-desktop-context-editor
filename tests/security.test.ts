import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { MAX_IMAGE_BYTES, readSafeImage } from "../src/image-security"

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const GIF87_BYTES = Buffer.from("GIF87a\x01\x00\x01\x00", "latin1")
const GIF89_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1")
const WEBP_BYTES = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "latin1")
const BMP_BYTES = Buffer.from([0x42, 0x4d, 0x1e, 0x00, 0x00, 0x00])
const AVIF_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18,
  0x66, 0x74, 0x79, 0x70, // ftyp
  0x61, 0x76, 0x69, 0x66, // avif
  0x00, 0x00, 0x00, 0x00,
  0x6d, 0x69, 0x66, 0x31, // mif1
  0x61, 0x76, 0x69, 0x66,
])
const AVIF_COMPAT_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18,
  0x66, 0x74, 0x79, 0x70, // ftyp
  0x69, 0x73, 0x6f, 0x6d, // isom (major)
  0x00, 0x00, 0x00, 0x00,
  0x61, 0x76, 0x69, 0x73, // avis (compatible)
  0x6d, 0x69, 0x66, 0x31,
])

describe("image-security readSafeImage", () => {
  let tmpDir = ""

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oce-sec-test-"))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  test("allows valid PNG, JPEG, GIF87a, GIF89a, WebP, BMP, and AVIF images", () => {
    const cases: Array<[string, Buffer, string]> = [
      ["ok.png", PNG_BYTES, "data:image/png;base64,"],
      ["ok.jpg", JPEG_BYTES, "data:image/jpeg;base64,"],
      ["ok.jpeg", JPEG_BYTES, "data:image/jpeg;base64,"],
      ["ok87.gif", GIF87_BYTES, "data:image/gif;base64,"],
      ["ok89.gif", GIF89_BYTES, "data:image/gif;base64,"],
      ["ok.webp", WEBP_BYTES, "data:image/webp;base64,"],
      ["ok.bmp", BMP_BYTES, "data:image/bmp;base64,"],
      ["ok.avif", AVIF_BYTES, "data:image/avif;base64,"],
      ["compat.avif", AVIF_COMPAT_BYTES, "data:image/avif;base64,"],
    ]

    for (const [name, bytes, prefix] of cases) {
      const file = path.join(tmpDir, name)
      fs.writeFileSync(file, bytes)
      const uri = readSafeImage(file)
      expect(uri.startsWith(prefix)).toBe(true)
      expect(uri).toBe(`${prefix}${bytes.toString("base64")}`)
    }
  })

  test("rejects disallowed extensions (.json, .env, .txt, .svg, .ico, .key)", () => {
    const files: Array<[string, string]> = [
      ["sample.json", '{"example":true}'],
      [".env", "MODE=test"],
      ["notes.txt", "hello"],
      ["xss.svg", "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"],
      ["favicon.ico", "\x00\x00\x01\x00"],
      ["sample.key", "not an image"],
    ]

    for (const [name, content] of files) {
      const file = path.join(tmpDir, name)
      fs.writeFileSync(file, content)
      expect(() => readSafeImage(file)).toThrow(/disallowed image extension/i)
    }
  })

  test("rejects spoofed extension (.env renamed to .png) via magic bytes check", () => {
    const spoofed = path.join(tmpDir, "spoofed.png")
    fs.writeFileSync(spoofed, "MODE=test\n")
    expect(() => readSafeImage(spoofed)).toThrow(/magic bytes mismatch/i)

    const wrongFormat = path.join(tmpDir, "actually-jpeg.png")
    fs.writeFileSync(wrongFormat, JPEG_BYTES)
    expect(() => readSafeImage(wrongFormat)).toThrow(/magic bytes mismatch/i)
  })

  test("rejects oversized (> 8 MiB), empty (0-byte), directory, and missing files", () => {
    const oversized = path.join(tmpDir, "huge.png")
    const buf = Buffer.alloc(MAX_IMAGE_BYTES + 1)
    PNG_BYTES.copy(buf, 0)
    fs.writeFileSync(oversized, buf)
    expect(() => readSafeImage(oversized)).toThrow(/too large/i)

    const empty = path.join(tmpDir, "empty.png")
    fs.writeFileSync(empty, Buffer.alloc(0))
    expect(() => readSafeImage(empty)).toThrow(/empty image file/i)

    const dirAsPng = path.join(tmpDir, "folder.png")
    fs.mkdirSync(dirAsPng)
    expect(() => readSafeImage(dirAsPng)).toThrow(/not a regular file/i)

    const missing = path.join(tmpDir, "does-not-exist.png")
    expect(() => readSafeImage(missing)).toThrow()
  })
})

describe("static security & renderer-bundle hygiene", () => {
  const repoRoot = path.resolve(import.meta.dir, "..")

  test("src/contract.ts and src/gui.tsx contain zero probe or removed IPC residue", () => {
    const contractSrc = fs.readFileSync(path.join(repoRoot, "src/contract.ts"), "utf8")
    const guiSrc = fs.readFileSync(path.join(repoRoot, "src/gui.tsx"), "utf8")

    expect(contractSrc).not.toMatch(/\bProbe\b/i)
    expect(guiSrc).not.toMatch(/\bProbe\b/i)

    for (const removed of ["dump", "locate", "assistant", "toolat"]) {
      const methodPattern = new RegExp(`\\b${removed}\\s*:`)
      expect(contractSrc).not.toMatch(methodPattern)
    }
  })

  test("renderer-evaluated modules contain zero top-level node:* import or require", () => {
    const files = [
      "src/gui.tsx",
      "src/message.ts",
      "src/undo.ts",
      "src/image-security.ts",
    ]
    const topLevelImport = /^\s*import\s+[\s\S]*?from\s+["']node:/m
    const topLevelRequire = /^(?!\s).*require\s*\(\s*["']node:/m

    for (const rel of files) {
      const content = fs.readFileSync(path.join(repoRoot, rel), "utf8")
      expect(content).not.toMatch(topLevelImport)
      expect(content).not.toMatch(topLevelRequire)
    }
  })

  test("all Ipc.define IDs match plugin id namespace prefix (<plugin.id>.*)", () => {
    const indexSrc = fs.readFileSync(path.join(repoRoot, "src/index.ts"), "utf8")
    const idMatch = indexSrc.match(/id\s*:\s*["']([^"']+)["']/)
    expect(idMatch).not.toBeNull()
    const pluginId = idMatch![1]
    expect(pluginId).toBe("context-editor")

    const contractSrc = fs.readFileSync(path.join(repoRoot, "src/contract.ts"), "utf8")
    const ipcIds = Array.from(contractSrc.matchAll(/Ipc\.define\(\s*\{[\s\S]*?id\s*:\s*["']([^"']+)["']/g)).map(
      (m) => m[1],
    )
    expect(ipcIds.length).toBeGreaterThanOrEqual(2)
    for (const ipcId of ipcIds) {
      expect(ipcId.startsWith(`${pluginId}.`), `IPC id "${ipcId}" must start with "${pluginId}."`).toBe(true)
    }
    expect(contractSrc).not.toContain("contextEditor.")
  })
})
