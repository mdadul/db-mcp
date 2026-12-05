// Resolves the "@server/" import alias to src/ when Node runs the server code directly, such as in
// the test runner or the UI preview. tsconfig "paths" covers type-checking, and esbuild and Bun read
// the same mapping, so only Node needs this hook.
import { registerHooks } from "node:module";

const ALIAS = "@server/";
const srcRoot = new URL("../src/", import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(ALIAS)) {
      return nextResolve(new URL(specifier.slice(ALIAS.length), srcRoot).href, context);
    }
    return nextResolve(specifier, context);
  },
});
