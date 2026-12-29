import { describe, expect, test } from "bun:test";

import {
  CHAT_TRANSPORT_ERROR_CODE,
  CHAT_TRANSPORT_ERROR_CODES,
} from "@stll/anonymize-chat";

import {
  chatErrorTranslationKey,
  offersSendWithoutAnonymization,
} from "@/features/chat/chat-request-error";
import { CHAT_TRANSPORT_ERROR_KEYS, toAPIError } from "@/lib/errors/api";

const refusedWith = (code: string) =>
  new Error(JSON.stringify({ code, message: "refused" }));

/** After these the member is not offered to send without anonymization. */
const NO_RAW_SEND: ReadonlySet<string> = new Set([
  CHAT_TRANSPORT_ERROR_CODE.anonymizationFailed,
  CHAT_TRANSPORT_ERROR_CODE.anonymizationLimitReached,
]);

describe("a send refused at the anonymized boundary", () => {
  test("says the agent on the member's computer is why, for a turn there", () => {
    expect(
      chatErrorTranslationKey(
        refusedWith(CHAT_TRANSPORT_ERROR_CODE.localRunAnonymizedRefusal),
      ),
    ).toBe("errors.apiCodes.localRunAnonymizedRefusal");
  });

  test("says the agent is why, and names no file, for a turn in the agent sandbox", () => {
    expect(
      chatErrorTranslationKey(
        refusedWith(CHAT_TRANSPORT_ERROR_CODE.agentRunAnonymizedRefusal),
      ),
    ).toBe("errors.apiCodes.agentRunAnonymizedRefusal");
  });

  test("keeps the attachment copy for an attachment stella cannot anonymize", () => {
    expect(
      chatErrorTranslationKey(
        refusedWith(CHAT_TRANSPORT_ERROR_CODE.thirdPartyBoundaryRefusal),
      ),
    ).toBe("chat.sendErrorAnonymizationBlocked");
  });

  for (const code of CHAT_TRANSPORT_ERROR_CODES) {
    const refusals = [
      { where: "a stored turn's failure", error: refusedWith(code) },
      {
        where: "a refused request",
        error: new TypeError("Request failed", {
          cause: toAPIError({ status: 422, value: { code, message: "x" } }),
        }),
      },
    ];
    for (const { where, error } of refusals) {
      test(`reads ${code} from ${where}`, () => {
        expect(chatErrorTranslationKey(error)).toBe(
          CHAT_TRANSPORT_ERROR_KEYS[code],
        );
        expect(offersSendWithoutAnonymization(error)).toBe(
          !NO_RAW_SEND.has(code),
        );
      });
    }
  }

  test("offers no raw send for any other failure", () => {
    expect(offersSendWithoutAnonymization(new Error("model_unavailable"))).toBe(
      false,
    );
    expect(
      offersSendWithoutAnonymization(
        toAPIError({ status: 500, value: { message: "x" } }),
      ),
    ).toBe(false);
  });
});
