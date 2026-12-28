import { Result } from "better-result";
import { spyOn } from "bun:test";

import {
  outboundRequests,
  SafeOutboundFetchError,
  validateOutboundFetchTarget,
} from "@/api/lib/safe-outbound-fetch";

/** What the names of a test's outside services resolve to. */
const PUBLIC_ADDRESS = { address: "93.184.215.14", family: 4 } as const;

/**
 * Answers the requests the outbound owner streams, after its own checks of
 * the address; only the name lookup is answered for it. A request `answer`
 * has nothing for fails as an unreachable host. Returns the undo.
 */
export const answerOutboundStreams = (
  answer: (url: string) => Response | undefined,
): (() => void) => {
  const spy = spyOn(outboundRequests, "stream").mockImplementation(
    async ({ network, url }) => {
      const target = await validateOutboundFetchTarget(url, {
        network,
        resolveAddresses: async () =>
          await Promise.resolve(Result.ok([PUBLIC_ADDRESS])),
      });
      return target.andThen((checked) => {
        const response = answer(checked.url.href);
        return response === undefined
          ? Result.err(
              new SafeOutboundFetchError({
                message: `The test answers nothing at ${checked.url.href}`,
              }),
            )
          : Result.ok({
              body: response.body ?? new Blob([]).stream(),
              headers: response.headers,
              ok: response.ok,
              status: response.status,
            });
      });
    },
  );
  return () => {
    spy.mockRestore();
  };
};
