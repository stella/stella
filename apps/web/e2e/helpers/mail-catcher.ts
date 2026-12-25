import type { APIRequestContext } from "@playwright/test";
import * as v from "valibot";

import { API_REQUEST_TIMEOUT_MS } from "./api";
import { expect } from "./test";

/** The mail server of the `mail` journey service; it keeps every email. */
const MAIL_CATCHER_ORIGIN = "http://127.0.0.1:8025";

const foundSchema = v.object({
  messages: v.array(v.object({ ID: v.string() })),
});
const emailSchema = v.object({
  Subject: v.string(),
  Text: v.string(),
  Attachments: v.array(v.unknown()),
});

const read = async (
  request: APIRequestContext,
  path: string,
  params: Record<string, string> = {},
): Promise<unknown> => {
  const response = await request.get(`${MAIL_CATCHER_ORIGIN}/api/v1/${path}`, {
    params,
    timeout: API_REQUEST_TIMEOUT_MS,
  });
  expect(response.ok(), await response.text()).toBe(true);
  const body: unknown = await response.json();
  return body;
};

/** Every email one address has received. */
export const readEmailsTo = async (
  request: APIRequestContext,
  address: string,
) => {
  const { messages } = v.parse(
    foundSchema,
    await read(request, "search", { query: `to:"${address}"` }),
  );
  return await Promise.all(
    messages.map(async ({ ID }) =>
      v.parse(emailSchema, await read(request, `message/${ID}`)),
    ),
  );
};
