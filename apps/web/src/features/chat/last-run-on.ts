import { Result } from "better-result";
import * as v from "valibot";

import {
  CHAT_LAST_RUN_ON_ORIGIN,
  type ChatLastRunOn,
  chatLastRunOnOf,
  chatLastRunOnSchema,
  type ChatLastRunOnUpdate,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";

import { getTranslator } from "@/i18n/translator";
import { browserStorage } from "@/lib/account/browser-storage";
import { userStorageKey } from "@/lib/account/user-scoped-storage";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";

/**
 * The member's last Run on choice in an organization, which a new chat
 * starts from. The server keeps it, so every client of theirs follows the
 * same one, and hands it back in a new chat's read (`lastRunOn`).
 */

/** Shorter than the wait of the send that needs the read behind a write. */
const WRITE_TIMEOUT_MS = 5000;

const store = async (update: ChatLastRunOnUpdate) =>
  await Result.tryPromise(
    async () =>
      await invokeAppOnlyWrite(
        "organization-settings.my-chat-run-on.update",
        async () =>
          unwrapApiResponse(
            await api["organization-settings"]["my-chat-run-on"].post(update, {
              fetch: {
                // A pick stands also when the page is left right after it.
                keepalive: true,
                signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
              },
            }),
          ),
      ),
  );

/** Each organization's newest pick being stored, in the order of the picks. */
const storing = new Map<string, Promise<void>>();

/** Stores the member's own pick. A failure is shown; the chat keeps the pick. */
export const rememberLastRunOn = async (
  organizationId: string,
  target: ChatRunTarget,
): Promise<void> => {
  const previous = storing.get(organizationId);
  const write = (async () => {
    await previous;
    const stored = await store({
      lastRunOn: chatLastRunOnOf(target),
      origin: CHAT_LAST_RUN_ON_ORIGIN.picked,
    });
    if (Result.isError(stored)) {
      notifyUserError(stored.error, getTranslator()("errors.actionFailed"));
    }
  })();
  storing.set(organizationId, write);
  await write;
};

const BROWSER_CHOICES_KEY = "stella.chat.runOnPreference";
const browserChoicesSchema = v.object({
  state: v.object({ byOrganization: v.record(v.string(), v.unknown()) }),
});

/** Typed `unknown` on purpose: it reads stored JSON. */
const parseBrowserChoices = (raw: string): Record<string, unknown> => {
  const parsed = v.safeParse(
    v.pipe(v.string(), v.parseJson(), browserChoicesSchema),
    raw,
  );
  return parsed.success ? parsed.output.state.byOrganization : {};
};

/**
 * A choice this browser remembered before the server kept them goes to the
 * server once and leaves the browser. Without it a member who chose the
 * cloud could find their next chat on their computer. Remove it, with the
 * key's storage family, once browsers that chatted before this release have
 * opened a chat since.
 */
const handOverBrowserChoice = async (organizationId: string) => {
  const storage = browserStorage("local");
  const key = userStorageKey(BROWSER_CHOICES_KEY);
  const raw = storage?.getItem(key) ?? null;
  if (storage === null || raw === null) {
    return;
  }
  const { [organizationId]: choice, ...others } = parseBrowserChoices(raw);
  const remembered = v.safeParse(chatLastRunOnSchema, choice);
  if (remembered.success) {
    const lastRunOn: ChatLastRunOn = remembered.output;
    // A new chat's start is not asked for on a choice the server lacks.
    (
      await store({ lastRunOn, origin: CHAT_LAST_RUN_ON_ORIGIN.browser })
    ).unwrap();
  }
  if (Object.keys(others).length === 0) {
    storage.removeItem(key);
    return;
  }
  storage.setItem(
    key,
    JSON.stringify({ state: { byOrganization: others }, version: 1 }),
  );
};

/**
 * Resolves once the server holds the member's newest choice, as far as this
 * browser knows it. Everything that asks where a new chat starts waits here.
 */
export const settleLastRunOn = async (
  organizationId: string,
): Promise<void> => {
  await storing.get(organizationId);
  await handOverBrowserChoice(organizationId);
};
