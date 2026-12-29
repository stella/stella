import { describe, expect, test } from "bun:test";

import { AwsRequestError } from "@/api/lib/aws/sigv4";
import { emailWasNotAccepted } from "@/api/lib/email/not-accepted";

const aws = (
  props: Pick<
    ConstructorParameters<typeof AwsRequestError>[0],
    "reason" | "status"
  >,
) => new AwsRequestError({ message: "failed", ...props });
const smtp = (props: Record<string, unknown>) =>
  Object.assign(new Error("failed"), props);

describe("whether a failed send certainly left no message", () => {
  test.each([
    ["throttled", aws({ reason: "http-error", status: 429 })],
    ["refused", aws({ reason: "http-error", status: 400 })],
    ["without credentials", aws({ reason: "credentials-unavailable" })],
    ["answered by the relay", smtp({ code: "EMESSAGE", responseCode: 451 })],
    ["addressed to no address", smtp({ code: "EENVELOPE", command: "API" })],
    ["never connected", smtp({ code: "ESOCKET", syscall: "connect" })],
  ])("%s: it did not go", (_, error) => {
    expect(emailWasNotAccepted(error)).toBe(true);
  });

  test.each([
    ["the connection broke", aws({ reason: "transport" })],
    ["the service failed", aws({ reason: "http-error", status: 503 })],
    [
      "the relay hung up",
      smtp({ code: "ECONNECTION", command: "CONN", syscall: "read" }),
    ],
    [
      "the relay refused DATA without a code",
      smtp({ code: "EENVELOPE", command: "DATA" }),
    ],
    ["anything else", "failed"],
  ])("%s: it may have gone", (_, error) => {
    expect(emailWasNotAccepted(error)).toBe(false);
  });
});
