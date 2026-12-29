import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "vite";

import { stackUsePlugin } from "./stack-use-plugin.ts";

test("counts requests to the web server and a page that stays open", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "stack-use-web-"));
  const ticks: (() => void)[] = [];
  const plugin = stackUsePlugin({
    rootDir,
    schedule: (write) => {
      ticks.push(write);
    },
  });
  const server = await createServer({
    configFile: false,
    logLevel: "silent",
    plugins: [plugin],
    root: rootDir,
    server: { host: "127.0.0.1", port: 0 },
  });
  const count = () => {
    for (const tick of ticks) {
      tick();
    }
    return Number(
      readFileSync(path.join(rootDir, ".stella-dev/use-web"), "utf-8"),
    );
  };
  try {
    await server.listen();
    expect(count()).toBe(0);
    const url = server.resolvedUrls?.local.at(0) ?? "";
    await (await fetch(url)).text();
    expect(count()).toBe(1);

    const page = new WebSocket(url.replace("http", "ws"), "vite-hmr");
    await new Promise((resolve, reject) => {
      page.addEventListener("open", resolve, { once: true });
      page.addEventListener("error", reject, { once: true });
    });
    const whileOpen = count();
    expect(count()).toBeGreaterThan(whileOpen);
    page.close();
  } finally {
    await server.close();
    rmSync(rootDir, { force: true, recursive: true });
  }
});
