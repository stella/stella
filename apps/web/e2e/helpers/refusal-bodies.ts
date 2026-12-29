import type { CDPSession, Page, Response } from "@playwright/test";
import { Result } from "better-result";

import { REQUEST_ID_HEADER } from "@stll/api-contract/request-id-header";

export type RefusalBody =
  | { type: "read"; text: string }
  /** Not a wrong body: the test never saw one. */
  | { type: "unread"; reason: string };

const takeBody = async (
  session: CDPSession,
  requestId: string,
): Promise<RefusalBody> => {
  const taken = await Result.tryPromise(
    async () => await session.send("Fetch.getResponseBody", { requestId }),
  );
  if (taken.isErr()) {
    return { type: "unread", reason: String(taken.error.cause) };
  }
  const { body, base64Encoded } = taken.value;
  return {
    type: "read",
    text: base64Encoded ? Buffer.from(body, "base64").toString("utf-8") : body,
  };
};

type KeepRefusalBodiesOptions = {
  page: Page;
  origin: string;
  status: number;
};

/**
 * Keeps the body of every answer with `status`. The browser drops a body once
 * the page moves on, so reading it from the `response` event is a race. Here
 * the browser holds each answer at its headers, and the page gets it only
 * after its body was taken: whoever sees the response finds the body.
 */
export const keepRefusalBodies = async ({
  page,
  origin,
  status,
}: KeepRefusalBodiesOptions) => {
  const bodies = new Map<string, RefusalBody>();
  const session = await page.context().newCDPSession(page);
  // Hands the answer to its page. It fails only for a request the page gave
  // up meanwhile, which then never has a response event either.
  const release = async (requestId: string) =>
    await Result.tryPromise(
      async () => await session.send("Fetch.continueRequest", { requestId }),
    );
  session.on(
    "Fetch.requestPaused",
    ({ requestId, responseStatusCode, responseHeaders = [] }) => {
      const id = responseHeaders.find(
        ({ name }) => name.toLowerCase() === REQUEST_ID_HEADER,
      )?.value;
      if (responseStatusCode !== status || id === undefined) {
        void release(requestId);
        return;
      }
      void takeBody(session, requestId).then(async (body) => {
        bodies.set(id, body);
        return await release(requestId);
      });
    },
  );
  // Only the app's own calls: live event streams and documents are never held.
  await session.send("Fetch.enable", {
    patterns: [
      {
        urlPattern: `${origin}/*`,
        resourceType: "Fetch",
        requestStage: "Response",
      },
    ],
  });
  return {
    bodyOf: (response: Response): RefusalBody => {
      const id = response.headers()[REQUEST_ID_HEADER];
      return (
        (id === undefined ? undefined : bodies.get(id)) ?? {
          type: "unread",
          reason: `no body was kept for request ${id ?? "without an id"}`,
        }
      );
    },
  };
};
