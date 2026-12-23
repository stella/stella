import type { APIRequestContext } from "@playwright/test";
import * as v from "valibot";

import { API_REQUEST_TIMEOUT_MS } from "./api";
import { e2eEnv } from "./env";
import { expect } from "./test";

const foundSchema = v.object({
  messages: v.array(v.object({ ID: v.string() })),
});
const emailSchema = v.object({
  Subject: v.string(),
  Text: v.string(),
  Attachments: v.array(v.unknown()),
});

const read = async (request: APIRequestContext, path: string) => {
  const response = await request.get(
    `${e2eEnv.mailCatcherOrigin}/api/v1/${path}`,
    {
      timeout: API_REQUEST_TIMEOUT_MS,
    },
  );
  expect(response.ok(), await response.text()).toBe(true);
  return await response.json();
};

/** Every email one address has received. */
export const readEmailsTo = async (
  request: APIRequestContext,
  address: string,
) => {
  const { messages } = v.parse(
    foundSchema,
    await read(
      request,
      `search?query=${encodeURIComponent(`to:"${address}"`)}`,
    ),
  );
  return await Promise.all(
    messages.map(async ({ ID }) =>
      v.parse(emailSchema, await read(request, `message/${ID}`)),
    ),
  );
};
