import { panic } from "better-result";

import { InfoSoudClient } from "@stll/infosoud";

import { isRecord } from "@/api/lib/type-guards";

export const INFO_SOUD_LOOKUP_ARGS = {
  source: {
    type: "cz-infosoud",
    court: "Nejvyšší soud",
    file_number: "30 Cdo 161/2024",
  },
} as const;

export const replayInfoSoudClient = (body: string) => {
  const requests: string[] = [];
  const client = new InfoSoudClient({
    delayMs: 0,
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requests.push(url.pathname);
      switch (url.pathname) {
        case "/api/v1/organizace/lov":
        case "/api/v1/organizace/podrizene/lov":
          return Response.json([]);
        case "/api/v1/rizeni/vyhledej": {
          if (typeof init?.body !== "string") {
            return panic("InfoSoud case lookup must post JSON");
          }
          const request: unknown = await new Response(init.body).json();
          if (!isRecord(request) || request["typOrganizace"] !== "NEJVYSSI") {
            return panic("InfoSoud case lookup must request the Supreme Court");
          }
          return new Response(body, {
            headers: { "content-type": "application/json" },
          });
        }
        case "/api/v1/jednani/vyhledej":
          return Response.json({}, { status: 400 });
        default:
          return panic("Unexpected InfoSoud replay URL");
      }
    },
  });
  return { client, requests };
};

export const infoSoudReplayBody = async () =>
  await Bun.file(`${import.meta.dir}/infosoud-case.json`).text();
