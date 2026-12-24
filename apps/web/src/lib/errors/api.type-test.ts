import { APIError } from "@/lib/errors/api";

const message = "Lost";
declare const status: number;

export const allowed = [
  new APIError({ message, status: 404 }),
  new APIError({ message, status }),
  new APIError({ message, status: 0, transportKind: "network" }),
  new APIError({ message, status: 0, transportKind: "protocol" }),
  new APIError({ message, status: 502, transportKind: "protocol" }),
] satisfies readonly APIError[];

export const refused = [
  // @ts-expect-error status 0 means no answer, so it names how it was lost
  new APIError({ message, status: 0 }),
  // @ts-expect-error a request that got no answer has no status
  new APIError({ message, status: 503, transportKind: "timeout" }),
  // @ts-expect-error a request that got no answer has no status
  new APIError({ message, status, transportKind: "aborted" }),
];
