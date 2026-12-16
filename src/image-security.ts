// Hardened local image reader for `[[image: <path>]]` chat embeds.
//
// Security boundaries:
//   1. Strict raster image extension whitelist (no .svg, no .ico, no fallback).
//   2. Binary magic-byte verification matching the claimed extension.
//   3. Regular-file check, non-empty check, and 8 MiB hard size cap.
//
// All node:* built-ins are required lazily inside functions so this module can
// be safely bundled into dist/gui-experimental.cjs and evaluated in renderer.

declare const require: (id: string) => unknown

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024

export const ALLOWED_IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const AVIF_BRANDS = new Set(["avif", "avis", "mif1"])

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || bytes.length < offset + length) return ""
  let out = ""
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(bytes[offset + i])
  }
  return out
}

function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIG.length) return false
  for (let i = 0; i < PNG_SIG.length; i += 1) {
    if (bytes[i] !== PNG_SIG[i]) return false
  }
  return true
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
}

function isGif(bytes: Uint8Array): boolean {
  if (bytes.length < 6) return false
  const header = asciiAt(bytes, 0, 6)
  return header === "GIF87a" || header === "GIF89a"
}

function isWebp(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && asciiAt(bytes, 0, 4) === "RIFF" && asciiAt(bytes, 8, 4) === "WEBP"
}

function isBmp(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d
}

function isAvif(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false
  if (asciiAt(bytes, 4, 4) !== "ftyp") return false
  const boxSize =
    ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0
  // Standard ISO BMFF ftyp box must be at least 12 bytes (size + type + majorBrand)
  // and cannot exceed the file length.
  if (boxSize < 12 || boxSize > bytes.length) return false
  const majorBrand = asciiAt(bytes, 8, 4)
  if (AVIF_BRANDS.has(majorBrand)) return true

  // Compatible brands begin at offset 16 (after size[4], type[4], major[4], minorVersion[4]).
  // If boxSize < 16 there are NO compatible brands inside the ftyp box.
  if (boxSize < 16) return false
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    if (AVIF_BRANDS.has(asciiAt(bytes, offset, 4))) return true
  }
  return false
}

/** Validates that raw file bytes match the expected binary header for `ext`. */
export function validateImageMagic(ext: string, bytes: Uint8Array): boolean {
  switch (ext.toLowerCase()) {
    case ".png":
      return isPng(bytes)
    case ".jpg":
    case ".jpeg":
      return isJpeg(bytes)
    case ".gif":
      return isGif(bytes)
    case ".webp":
      return isWebp(bytes)
    case ".bmp":
      return isBmp(bytes)
    case ".avif":
      return isAvif(bytes)
    default:
      return false
  }
}

const UNC_OR_DEVICE_RE = /^[\\/]{2}/
const DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/
const POSIX_ABS_RE = /^\/(?![\\/])/

/**
 * Validates that a candidate local image path is safe before touching the filesystem:
 * - rejects null bytes, all `file:` URIs (regardless of percent-encoding),
 *   UNC/SMB shares & mixed-slash UNC (`\\host`, `//host`, `/\host`, `\/host`),
 *   Windows device paths (`\\?\`, `\\.\`), path traversal (`..` segments),
 *   non-drive backslash paths (`\foo`), and relative paths.
 * - also re-validates `path.normalize(target)` and `path.resolve(target)` against UNC/device prefixes.
 */
export function assertSafeLocalImagePath(filePath: string): string {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("invalid image path: empty path")
  }
  const target = filePath.trim()
  if (target.includes("\0")) {
    throw new Error("invalid image path: null byte rejected")
  }
  if (/^file:/i.test(target)) {
    throw new Error("disallowed image URI scheme: file:// is rejected")
  }
  if (UNC_OR_DEVICE_RE.test(target)) {
    throw new Error("disallowed UNC or device image path")
  }
  const segments = target.split(/[\\/]+/)
  if (segments.some((seg) => seg === "..")) {
    throw new Error("disallowed path traversal segment (..) in image path")
  }
  if (!DRIVE_ABS_RE.test(target) && !POSIX_ABS_RE.test(target)) {
    throw new Error("disallowed non-absolute image path")
  }

  const path = require("node:path") as {
    normalize: (p: string) => string
    resolve: (p: string) => string
  }
  const normalized = path.normalize(target)
  if (UNC_OR_DEVICE_RE.test(normalized)) {
    throw new Error("disallowed normalized UNC or device image path")
  }
  const resolved = path.resolve(target)
  if (UNC_OR_DEVICE_RE.test(resolved)) {
    throw new Error("disallowed resolved UNC or device image path")
  }
  return target
}

/**
 * Safely reads a local raster image file and returns a `data:<mime>;base64,...` URI.
 * Throws a descriptive error for UNC/network paths, path traversal, disallowed extensions,
 * mismatched magic bytes, empty files, oversized files (> 8 MiB), non-regular files, or missing paths.
 */
export function readSafeImage(filePath: string): string {
  const target = assertSafeLocalImagePath(filePath)
  const path = require("node:path") as { extname: (p: string) => string }
  const ext = path.extname(target).toLowerCase()
  const mime = ALLOWED_IMAGE_MIME[ext]
  if (!mime) {
    throw new Error(`disallowed image extension: ${ext || "(none)"}`)
  }

  const fs = require("node:fs") as {
    openSync: (p: string, flags: string) => number
    fstatSync: (fd: number) => { isFile: () => boolean; size: number }
    readSync: (fd: number, buf: Buffer, offset: number, length: number, position: number | null) => number
    closeSync: (fd: number) => void
  }

  // Open once and operate strictly on the single fd to eliminate stat->read TOCTOU.
  const fd = fs.openSync(target, "r")
  let buffer: Buffer
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) {
      throw new Error(`not a regular file: ${target}`)
    }
    if (stat.size <= 0) {
      throw new Error(`empty image file: ${target}`)
    }
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new Error(`image file too large: ${stat.size} bytes (max ${MAX_IMAGE_BYTES})`)
    }

    const chunks: Buffer[] = []
    let total = 0
    const chunkSize = Math.min(65536, stat.size + 1)
    while (true) {
      const remaining = MAX_IMAGE_BYTES + 1 - total
      if (remaining <= 0) break
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining))
      const n = fs.readSync(fd, buf, 0, buf.length, total)
      if (n <= 0) break
      total += n
      if (total > MAX_IMAGE_BYTES) {
        throw new Error(`image file too large: exceeded ${MAX_IMAGE_BYTES} bytes during read`)
      }
      chunks.push(n === buf.length ? buf : buf.subarray(0, n))
    }
    if (total <= 0) {
      throw new Error(`empty image file: ${target}`)
    }
    buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total)
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      /* ignore close failure */
    }
  }

  if (!validateImageMagic(ext, buffer)) {
    throw new Error(`image magic bytes mismatch for extension ${ext}: ${target}`)
  }

  return `data:${mime};base64,${buffer.toString("base64")}`
}
