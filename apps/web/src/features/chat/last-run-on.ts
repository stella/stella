import { Result } from "better-result";
import * as v from "valibot";

import {
  CHAT_LAST_RUN_ON_ORIGIN,
  CHAT_RUN_TARGET_KIND,
  chatLastRunOnOf,
  chatLastRunOnSchema,
  type ChatLastRunOnUpdate,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";

import { getTranslator } from "@/i18n/translator";
import { browserStorage } from "@/lib/account/browser-storage";
import {
  isCurrentStorageOwner,
  storageOwner,
  userStorageKey,
} from "@/lib/account/user-scoped-storage";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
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
  await Result.tryPromise({
    try: async () =>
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
    // As it was thrown, so what is said and reported names the real failure.
    catch: (error) => error,
  });

type RunOnPick = {
  /** `null` where the place could not be read, so none was shown. */
  shown: ChatRunTarget | null;
  picked: ChatRunTarget;
};

/**
 * What a pick tells of the member's last choice: the place, once they change
 * it (the cloud, or an agent on their computer); the model and effort of an
 * agent already chosen. `null` for anything else, as a permission: a chat may
 * run where the server started it, which its member never chose.
 */
export const lastRunOnUpdateOf = ({
  shown,
  picked,
}: RunOnPick): ChatLastRunOnUpdate | null => {
  const lastRunOn = chatLastRunOnOf(picked);
  if (shown?.kind !== picked.kind) {
    return { lastRunOn, origin: CHAT_LAST_RUN_ON_ORIGIN.picked };
  }
  if (
    shown.kind === CHAT_RUN_TARGET_KIND.cloud ||
    picked.kind === CHAT_RUN_TARGET_KIND.cloud
  ) {
    return null;
  }
  if (shown.harness !== picked.harness) {
    return { lastRunOn, origin: CHAT_LAST_RUN_ON_ORIGIN.picked };
  }
  return shown.model === picked.model &&
    shown.reasoningEffort === picked.reasoningEffort
    ? null
    : { lastRunOn, origin: CHAT_LAST_RUN_ON_ORIGIN.adjusted };
};

/** The picks being stored, one after another in the order they were made. */
let storing: Promise<void> | null = null;

/** Stores the member's own pick. A failure is shown; the chat keeps the pick. */
export const rememberLastRunOn = async (
  update: ChatLastRunOnUpdate,
): Promise<void> => {
  const previous = storing;
  const write = (async () => {
    await previous;
    const stored = await store(update);
    if (Result.isError(stored)) {
      notifyUserError(
        stored.error,
        getTranslator()("chat.answerEdit.acceptFailed"),
      );
    }
  })();
  storing = write;
  await write;
  if (storing === write) {
    storing = null;
  }
};

const BROWSER_CHOICES_KEY = "stella.chat.runOnPreference";
const browserChoicesSchema = v.object({
  state: v.object({ byOrganization: v.record(v.string(), v.unknown()) }),
});

/** Every organization's choice in this browser, of the member signed in. */
const readBrowserChoices = (): Record<string, unknown> => {
  const parsed = v.safeParse(
    v.pipe(v.string(), v.parseJson(), browserChoicesSchema),
    browserStorage("local")?.getItem(userStorageKey(BROWSER_CHOICES_KEY)),
  );
  return parsed.success ? parsed.output.state.byOrganization : {};
};

/** Drops one organization's choice; another's still waits for its own chat. */
const forgetBrowserChoice = (organizationId: string) => {
  const storage = browserStorage("local");
  const key = userStorageKey(BROWSER_CHOICES_KEY);
  const { [organizationId]: _handedOver, ...others } = readBrowserChoices();
  if (Object.keys(others).length === 0) {
    storage?.removeItem(key);
    return;
  }
  storage?.setItem(
    key,
    JSON.stringify({ state: { byOrganization: others }, version: 1 }),
  );
};

/**
 * The hand-overs that failed since the page was opened, each by the member
 * and organization whose choice it was: no other chat's wait depends on it.
 */
const failedHandOvers = new Set<string>();
const handOverKey = (organizationId: string) =>
  `${userStorageKey(BROWSER_CHOICES_KEY)}:${organizationId}`;

/**
 * A choice this browser remembered before the server kept them goes to the
 * server once and leaves the browser. Without it a member who chose the
 * cloud could find their next chat on their computer. One the server did not
 * take stays for the next chat, and this one opens without it. Remove it,
 * with the key's storage family, once browsers that chatted before this
 * release have opened a chat since.
 */
const handOverBrowserChoice = async (organizationId: string) => {
  const owner = storageOwner();
  const attempt = handOverKey(organizationId);
  const remembered = v.safeParse(
    chatLastRunOnSchema,
    readBrowserChoices()[organizationId],
  );
  if (remembered.success) {
    const stored = await store({
      lastRunOn: remembered.output,
      origin: CHAT_LAST_RUN_ON_ORIGIN.browser,
    });
    if (Result.isError(stored)) {
      failedHandOvers.add(attempt);
      getAnalytics().captureError(stored.error, {
        fingerprintKey: "chat:hand-over-run-on",
        scope: { type: "handler", handlerId: "chat:hand-over-run-on" },
      });
      return;
    }
  }
  // Another member may have signed in meanwhile; their entry is their own.
  if (isCurrentStorageOwner(owner)) {
    forgetBrowserChoice(organizationId);
  }
};

/**
 * How to bring the member's newest choice, as far as this browser knows it,
 * to the server; `null` when the server holds it already. It never fails:
 * everything that asks where a new chat starts waits for it, and the chat
 * opens either way. A hand-over that failed once on this page is tried again
 * beside that member's next chat in the organization, which no longer waits.
 */
export const unsettledLastRunOn = (
  organizationId: string,
): (() => Promise<void>) | null =>
  storing === null && readBrowserChoices()[organizationId] === undefined
    ? null
    : async () => {
        await storing;
        const failedBefore = failedHandOvers.has(handOverKey(organizationId));
        const handedOver = handOverBrowserChoice(organizationId);
        if (failedBefore) {
          detached(handedOver, "last-run-on.hand-over");
          return;
        }
        await handedOver;
      };
