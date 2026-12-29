import { expect } from "@playwright/test";
import { panic } from "better-result";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";

import { REQUEST_ID_HEADER } from "@stll/api-contract/request-id-header";

import { keepRefusalBodies } from "../helpers/refusal-bodies";
import { test } from "../helpers/storm-watch-fixture";

test.use({
  storageState: { cookies: [], origins: [] },
  screenshot: "off",
  trace: "off",
  video: "off",
});

const REFUSED_STATUS = 412;
const REFUSAL = JSON.stringify({ code: "refused", message: "Příliš pozdě" });
const LOST_BODY = /navigated away/u;

/** Pages that ask for the refusal; the first two leave at its headers. */
const PAGES: Readonly<Record<string, string>> = {
  "/leaves":
    '<script>fetch("/refused").then(() => location.assign("/next"))</script>',
  "/leaves-held":
    '<script>fetch("/refused-held").then(() => location.assign("/next"))</script>',
  "/stays": '<script>fetch("/refused")</script>',
  "/next": "<title>Next page</title>",
};

const startServer = async () => {
  let held: ServerResponse | undefined;
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    if (url === "/refused" || url === "/refused-held") {
      response.writeHead(REFUSED_STATUS, {
        "content-type": "application/json",
        [REQUEST_ID_HEADER]: "req_1",
      });
      if (url === "/refused-held") {
        response.flushHeaders();
        held = response;
      } else {
        response.end(REFUSAL);
      }
      return;
    }
    if (url === "/next") {
      held?.end(REFUSAL);
    }
    response.setHeader("content-type", "text/html");
    response.end(PAGES[url] ?? "");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    return panic("The fixture server did not bind a TCP port");
  }
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
};

test("a refusal's body is kept although the page moves on at its headers", async ({
  page,
}) => {
  const { origin, close } = await startServer();
  try {
    const { bodyOf } = await keepRefusalBodies({
      page,
      origin,
      status: REFUSED_STATUS,
    });
    const refused = page.waitForResponse(`${origin}/refused`);
    await page.goto(`${origin}/leaves`, { waitUntil: "commit" });
    const refusal = await refused;
    await page.waitForURL(`${origin}/next`);

    // The page change really took the body away from a late reader.
    await expect(refusal.text()).rejects.toThrow(LOST_BODY);
    expect(bodyOf(refusal)).toEqual({ type: "read", text: REFUSAL });
  } finally {
    await close();
  }
});

test("a read from the response event loses the body when the page moves on", async ({
  page,
}) => {
  const { origin, close } = await startServer();
  try {
    const read = page
      .waitForResponse(`${origin}/refused-held`)
      .then(async (refusal) => await refusal.text());
    const lost = expect(read).rejects.toThrow(LOST_BODY);
    await page.goto(`${origin}/leaves-held`, { waitUntil: "commit" });
    await page.waitForURL(`${origin}/next`);
    await lost;
  } finally {
    await close();
  }
});

test("a body nobody kept is reported as unread, never as a wrong body", async ({
  page,
}) => {
  const { origin, close } = await startServer();
  try {
    const refused = page.waitForResponse(`${origin}/refused`);
    await page.goto(`${origin}/stays`);
    const refusal = await refused;
    const { bodyOf } = await keepRefusalBodies({
      page,
      origin,
      status: REFUSED_STATUS,
    });
    expect(bodyOf(refusal)).toEqual({
      type: "unread",
      reason: "no body was kept for request req_1",
    });
  } finally {
    await close();
  }
});
