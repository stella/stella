import type { PushOutcome } from "@/api/handlers/sharepoint/sync/push-link";
import type { FakeGraph } from "@/api/tests/helpers/fake-graph";
import { withOutboundTestFetchInterceptor } from "@/api/tests/helpers/outbound-test-fetch";

type DelayedRefusalOptions = {
  graph: FakeGraph;
  first: () => Promise<PushOutcome>;
  retry: () => Promise<PushOutcome>;
  beforeReplacementUpload?: () => Promise<void>;
};

/** Hold the original refusal until the restarted claim is ready to upload. */
export const replayDelayedRefusal = async ({
  graph,
  first,
  retry,
  beforeReplacementUpload,
}: DelayedRefusalOptions) => {
  const refused = Promise.withResolvers<undefined>();
  const resumed = Promise.withResolvers<undefined>();
  const settled = Promise.withResolvers<undefined>();
  let original = true;
  graph.failFragments({ type: "refuse", status: 423 });
  return await withOutboundTestFetchInterceptor(
    async (input, init) => {
      if (init?.method !== "PUT") {
        return await graph.fetch(input, init);
      }
      if (original) {
        original = false;
        const response = await graph.fetch(input, init);
        refused.resolve(undefined);
        await resumed.promise;
        return response;
      }
      resumed.resolve(undefined);
      await settled.promise;
      await beforeReplacementUpload?.();
      return await graph.fetch(input, init);
    },
    async () => {
      const delayed = first().finally(() => {
        refused.resolve(undefined);
        settled.resolve(undefined);
      });
      await refused.promise;
      return await Promise.all([
        delayed,
        retry().finally(() => resumed.resolve(undefined)),
      ]);
    },
  );
};
