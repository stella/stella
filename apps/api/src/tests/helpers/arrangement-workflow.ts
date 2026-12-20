import get from "@/api/handlers/rates/arrangement/get";
import type update from "@/api/handlers/rates/arrangement/update";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";

const arrangementFixture = ({
  context,
  workspaceId,
  userId,
  scopedRead,
  readEvents,
}: BillingWorkflow) => {
  const read = async () => ({
    configuration: await get.handler(
      createTestHandlerContext<Parameters<typeof get.handler>[0]>(
        context("GET", "owner", "/arrangement"),
      ),
    ),
    events: await scopedRead(readEvents),
  });
  const input = (revision: number) =>
    createTestHandlerContext<Parameters<typeof update.handler>[0]>({
      ...context("PUT", "owner", "/arrangement"),
      body: { mode: "hourly", currency: "EUR", revision },
    });

  return { read, input, workspaceId, userId };
};

export const withArrangementWorkflow = async (
  databaseUrl: string,
  run: (fixture: ReturnType<typeof arrangementFixture>) => Promise<void>,
) =>
  await withBillingWorkflow(databaseUrl, "rates", async (fixture) => {
    await run(arrangementFixture(fixture));
  });
