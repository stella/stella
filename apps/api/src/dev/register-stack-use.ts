import { panic } from "better-result";

import {
  countServedRequests,
  countStackUse,
  isServing,
  stackUseRoot,
} from "@stll/scripts/src/dev-stack-use";

import { requireLocalDevOpen } from "@/api/runtime-mode";

// Dev-only preload: no module may import it, and it refuses to load outside
// local development. Counts the requests this process answers, so the runner
// can stop an idle stack.
requireLocalDevOpen("Stack use");

const servers: unknown[] = [];
const onUse = countStackUse({
  isBusy: () => servers.some(isServing),
  rootDir: stackUseRoot() ?? panic("This stack does not count its use"),
  server: "api",
});

Bun.serve = new Proxy(Bun.serve, {
  apply: (serve, receiver, [options]: unknown[]): unknown => {
    const server: unknown = Reflect.apply(serve, receiver, [
      countServedRequests(options, onUse),
    ]);
    servers.push(server);
    return server;
  },
});
