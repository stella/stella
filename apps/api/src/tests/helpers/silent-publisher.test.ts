import { panic } from "better-result";
import { expect, test } from "bun:test";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { isOutboundTimeout } from "@/api/lib/safe-outbound-fetch";
import { createSilentPublisher } from "@/api/tests/helpers/silent-publisher";

test("every request reaches the publisher before a limit shorter than its connection ends it", async () => {
  const publisher = createSilentPublisher({ timeoutMs: 0 }); // timeout under test
  const paths = Array.from({ length: 20 }, (_, index) => `/feed/${index}`);
  try {
    const answers = await Promise.all(
      paths.map(
        async (path) =>
          await publisher.fetchBytesRequest({
            permit: grantThirdPartyOutboundPermit(),
            url: `https://publisher.example${path}`,
            maxBytes: 1024,
            timeoutMs: 30_000,
          }),
      ),
    );
    expect(new Set(publisher.received())).toEqual(new Set(paths));
    expect(
      answers.map((answer) =>
        answer.isErr() ? isOutboundTimeout(answer.error) : panic("An answer"),
      ),
    ).toEqual(paths.map(() => true));
  } finally {
    await publisher.stop();
  }
});
