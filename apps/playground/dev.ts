import { existsSync, realpathSync } from "node:fs";

import index from "./index.html";

const fixtures = "./public/fixtures";
Bun.serve({
  hostname: "127.0.0.1",
  port: 4200,
  development: { hmr: true },
  routes: {
    "/": index,
    "/fixtures/*": existsSync(fixtures)
      ? { dir: realpathSync(fixtures) }
      : false,
  },
  fetch: () => new Response("Not found", { status: 404 }),
});
