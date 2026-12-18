import fs from "node:fs"
import path from "node:path"

const js = fs.readFileSync(path.resolve("dist/embed-ui.js"), "utf8").replace(/<\/script/gi, "<\\/script")
const html = [
  "<!doctype html>",
  '<html lang="en">',
  '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>',
  "<body>",
  `<script>${js}</script>`,
  "</body></html>",
].join("")

fs.mkdirSync(path.resolve("gui"), { recursive: true })
fs.writeFileSync(
  path.resolve("gui/ui-html.ts"),
  `// Auto-generated from original src/ui/{session-browser,modal,styles,i18n}.\nexport const UI_HTML = ${JSON.stringify(html)}\n`,
  "utf8",
)
console.log(`Generated gui/ui-html.ts (${Buffer.byteLength(html, "utf8")} bytes)`)
