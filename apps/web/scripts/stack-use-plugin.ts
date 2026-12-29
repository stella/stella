import type { Plugin } from "vite";

import { countStackUse } from "@stll/scripts/src/dev-stack-use";

type StackUsePluginOptions = Pick<
  Parameters<typeof countStackUse>[0],
  "rootDir" | "schedule"
>;

// Counts the requests of a stack that stops when idle. An open page
// holds the update socket, so it counts too.
export const stackUsePlugin = (options: StackUsePluginOptions): Plugin => ({
  name: "stella-stack-use",
  apply: "serve",
  configureServer(server) {
    const onUse = countStackUse({
      ...options,
      isBusy: () => server.ws.clients.size > 0,
      server: "web",
    });
    server.middlewares.use((_request, _response, next) => {
      onUse();
      next();
    });
  },
});
