import { AsyncLocalStorage } from "node:async_hooks";

import { READER_SEAL_HEADER } from "@stll/api-contract/reader-address-seal";

/** What a render's own reads tell the owner of the shared render. */
export type SharedRender = {
  /** The API refused a read because the leading reader is over their limit. */
  leaderRefused: boolean;
};

const sharedRender = new AsyncLocalStorage<SharedRender>();

export const runSharedRender = <T>(render: SharedRender, run: () => T): T =>
  sharedRender.run(render, run);

const READER_LIMIT_STATUS = 429;

type ReadAnswer = {
  headers: ConstructorParameters<typeof Headers>[0];
  status: number;
};

/**
 * A 429 is the reader's own limit only on a read sent under the reader's seal;
 * without one it is the web server's, which every waiting reader shares. A
 * limit that is common to all readers answers 503.
 */
export const noteSharedRenderAnswer = ({
  headers,
  status,
}: ReadAnswer): void => {
  const render = sharedRender.getStore();
  if (
    render !== undefined &&
    status === READER_LIMIT_STATUS &&
    new Headers(headers).has(READER_SEAL_HEADER)
  ) {
    render.leaderRefused = true;
  }
};
