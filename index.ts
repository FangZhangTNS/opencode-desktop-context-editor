// Directory entry. OpenCode loads plugins listed in opencode.json by resolving
// the package's "." export, and a plain directory walk also finds this file so
// both paths reach the same server half.
export { default } from "./src/index"
