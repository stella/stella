import { panic } from "better-result";
import type { Plugin } from "vite";

// The code that names a page's reader to the API works on values only the
// server holds.
const SERVER_ONLY_MODULE =
  /[/\\](?:api-contract[/\\]src[/\\]reader-address-seal|account[/\\]page-reader\.(?:logic|server))\.ts(?:\?|$)/u;

export const assertNoServerOnlyModules = (moduleIds: Iterable<string>) => {
  for (const id of moduleIds) {
    if (SERVER_ONLY_MODULE.test(id)) {
      panic(`The browser bundle contains a server module: ${id}`);
    }
  }
};

export const serverOnlyBuildGuard = (): Plugin => ({
  name: "stella-server-only-build-guard",
  apply: "build",
  applyToEnvironment: (environment) => environment.name === "client",
  generateBundle(_options, bundle) {
    for (const output of Object.values(bundle)) {
      if (output.type === "chunk") {
        assertNoServerOnlyModules(Object.keys(output.modules));
      }
    }
  },
});
