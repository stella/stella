import { panic } from "better-result";

import { redeemDeliveryEndpoint } from "@/api/handlers/files/redeem-delivery";
import { createResponseSet } from "@/api/http/context";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { issueFileDeliveryLink } from "@/api/lib/file-delivery/grant";

const STORAGE_URL = "https://storage.example.test/object";
const EXPIRY = "2099-01-01T00:00:00.000Z";
const ROUTE = "/v1/file-content/delivery/:grant";

export const fileDeliveryScalingScenario = {
  name: "redeeming a temporary file delivery grant",
  definition: redeemDeliveryEndpoint,
  measure: async (outstandingGrants: number) => {
    const links = await Promise.all(
      Array.from(
        { length: outstandingGrants },
        async (_, index) =>
          await issueFileDeliveryLink({
            url: index === 0 ? STORAGE_URL : `${STORAGE_URL}/${String(index)}`,
            expiresAt: EXPIRY,
            ownedFile: undefined,
          }),
      ),
    );
    const link = (
      links.at(0) ?? panic("Expected a file delivery link")
    ).unwrap();
    const grant =
      new URL(link.downloadUrl).pathname.split("/").at(-1) ??
      panic("Expected a file delivery grant");

    return await runWithMeasuredQueryCounter(async (counter) => {
      const response = await redeemDeliveryEndpoint.run({
        ctx: {
          request: new Request(link.downloadUrl),
          server: null,
          path: new URL(link.downloadUrl).pathname,
          route: ROUTE,
          routeEntry: undefined,
          params: { grant },
          query: {},
          set: createResponseSet(),
        },
        route: ROUTE,
        readBody: async () => await Promise.resolve(undefined),
      });
      if (
        !(response instanceof Response) ||
        response.status !== 302 ||
        response.headers.get("Location") !== STORAGE_URL
      ) {
        return panic(
          "Expected redemption to redirect to the signed destination",
        );
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify([...response.headers])),
        rows: 1,
      };
    });
  },
};
