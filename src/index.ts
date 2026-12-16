import { Plugin } from "@opencode/plugin"

// Server half of the plugin. It exists to register the plugin id: the desktop
// app loads the GUI half from ./gui-experimental and assigns this id to it.
export default Plugin.define({
  id: "context-editor",
  async setup() {
    return
  },
})
