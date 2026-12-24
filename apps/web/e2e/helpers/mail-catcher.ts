import type { APIRequestContext } from "@playwright/test";
import * as v from "valibot";

import { API_REQUEST_TIMEOUT_MS } from "./api";
import { expect } from "./test";

/** The mail server of the `mail` journey service; it keeps every email. */
const MAIL_CATCHER_ORIGIN = "http://127.0.0.1:8025";

const foundSchema = v.object({
  messages: v.array(v.object({ Subject: v.string() })),
});

/** Every email one address has received. */
export const readEmailsTo = async (
  request: APIRequestContext,
  address: string,
) => {
  const response = await request.get(`${MAIL_CATCHER_ORIGIN}/api/v1/search`, {
    params: { query: `to:"${address}"` },
    timeout: API_REQUEST_TIMEOUT_MS,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return v.parse(foundSchema, await response.json()).messages;
};
