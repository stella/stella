import { describe, expect, test } from "bun:test";

import { ANNOUNCED_REQUEST_FIELDS } from "@stll/api-contract/announced-request-fields";

import { createServerRequestFields } from "./server-request-fields";

const FIELD = "chat.expectedThread";
const serverUrl = "https://stella.example.com";
const signInOptions = {
  emailOtp: true,
  localPassword: false,
  social: { apple: false, google: false, microsoft: false },
};

const answering = (answer: () => Response | Promise<Response>) => {
  const asked: string[] = [];
  const fields = createServerRequestFields({
    fetch: async (url) => {
      asked.push(url);
      return await answer();
    },
    serverUrl,
  });
  return { asked, fields };
};

describe("the request fields a server takes", () => {
  test("are those it announces beside its sign-in options", async () => {
    const { asked, fields } = answering(() =>
      Response.json({
        ...signInOptions,
        requestFields: [...ANNOUNCED_REQUEST_FIELDS, "of.a.newer.server"],
      }),
    );
    expect(fields.takes(FIELD)).toBe(false);
    await fields.read();
    expect(asked).toEqual([`${serverUrl}/v1/auth/capabilities`]);
    for (const field of ANNOUNCED_REQUEST_FIELDS) {
      expect(fields.takes(field)).toBe(true);
    }
  });

  test.each([
    ["names none", () => Response.json(signInOptions)],
    [
      "names other ones",
      () => Response.json({ requestFields: ["chat.other"] }),
    ],
    ["names them unreadably", () => Response.json({ requestFields: FIELD })],
    ["answers no JSON", () => new Response("<html>")],
    ["fails", () => Response.json({ requestFields: [FIELD] }, { status: 503 })],
    ["is out of reach", async () => await Promise.reject(new TypeError("net"))],
  ])(
    "are none while the server %s, also after it named them",
    async (_, then) => {
      let answer: () => Response | Promise<Response> = () =>
        Response.json({ requestFields: [FIELD] });
      const { fields } = answering(async () => await answer());
      await fields.read();
      expect(fields.takes(FIELD)).toBe(true);
      answer = then;
      await fields.read();
      expect(fields.takes(FIELD)).toBe(false);
    },
  );

  test("are what the latest read says, whichever answers last", async () => {
    const first = Promise.withResolvers<Response>();
    const answers = [
      first.promise,
      Promise.resolve(Response.json(signInOptions)),
    ];
    const { fields } = answering(
      async () =>
        (await answers.shift()) ?? new Response(null, { status: 500 }),
    );
    const slow = fields.read();
    await fields.read();
    first.resolve(Response.json({ requestFields: [FIELD] }));
    await slow;
    expect(fields.takes(FIELD)).toBe(false);
  });
});
