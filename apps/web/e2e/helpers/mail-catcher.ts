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

type ReadOptions<Schema extends v.GenericSchema> = {
  path: string;
  params?: Record<string, string>;
  schema: Schema;
};

const read = async <Schema extends v.GenericSchema>(
  request: APIRequestContext,
  { path, params = {}, schema }: ReadOptions<Schema>,
) => {
  const response = await request.get(`${MAIL_CATCHER_ORIGIN}/api/v1/${path}`, {
    params,
    timeout: API_REQUEST_TIMEOUT_MS,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return v.parse(schema, await response.json());
};

/** Every email one address has received. */
export const readEmailsTo = async (
  request: APIRequestContext,
  address: string,
) => {
  const { messages } = await read(request, {
    path: "search",
    params: { query: `to:"${address}"` },
    schema: foundSchema,
  });
  return await Promise.all(
    messages.map(
      async ({ ID }) =>
        await read(request, { path: `message/${ID}`, schema: emailSchema }),
    ),
  );
};
