// Resolves the server's "@/" import alias to src/ when Node runs the server code directly, such as
// in the test runner or the UI preview. tsconfig "paths" covers type-checking, and esbuild and Bun
// read the same mapping, so only Node needs this hook.
import { registerHooks } from "node:module";

const srcRoot = new URL("../src/", import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      return nextResolve(new URL(specifier.slice(2), srcRoot).href, context);
    }
    return nextResolve(specifier, context);
  },
});
