import { AsyncLocalStorage } from "node:async_hooks";

import { READER_LIMIT_HEADER } from "@stll/api-contract/reader-address-seal";

import { SSR_REFUSAL_RETRY_AFTER_SECONDS } from "@/ssr-admission";

/** What a render's own reads tell the owner of the shared render. */
export type SharedRender = {
  /**
   * Set once the API refused a read because the leading reader is over their
   * limit: the `Retry-After` it gave.
   */
  leaderRetryAfter: string | null;
};

const sharedRender = new AsyncLocalStorage<SharedRender>();

export const runSharedRender = <T>(render: SharedRender, run: () => T): T =>
  sharedRender.run(render, run);

/** Only the API knows whose limit a read met, so it marks the reader's own. */
export const noteSharedRenderAnswer = ({
  headers,
}: Pick<Response, "headers">): void => {
  const render = sharedRender.getStore();
  if (render !== undefined && headers.has(READER_LIMIT_HEADER)) {
    render.leaderRetryAfter =
      headers.get("Retry-After") ?? String(SSR_REFUSAL_RETRY_AFTER_SECONDS);
  }
};
