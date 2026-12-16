import { gui } from "@opencode/plugin/gui/vite"
import { build } from "esbuild"
import { defineConfig } from "vite"

// Builds ./dist/gui-experimental.cjs, the bundle the desktop app loads for the
// window and main halves. `vite build --watch` rebuilds on every save and the
// app reloads the plugin in place.
export default defineConfig({
  plugins: [
    gui(),
    {
      // Desktop loads a single CJS entry without a reliable on-disk worker path.
      name: "context-editor-worker",
      resolveId(id) {
        if (id === "virtual:context-worker") return "\0" + id
      },
      async load(id) {
        if (id !== "\0virtual:context-worker") return
        const result = await build({
          entryPoints: ["src/worker.ts"], platform: "node", format: "cjs", bundle: true,
          minify: true, write: false, metafile: true,
        })
        for (const file of Object.keys(result.metafile.inputs)) this.addWatchFile(file)
        return `export default ${JSON.stringify(result.outputFiles[0].text)}`
      },
    },
  ],
})
