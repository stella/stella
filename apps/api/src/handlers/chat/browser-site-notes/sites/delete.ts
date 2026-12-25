import { Result } from "better-result";
import * as v from "valibot";

import {
  BROWSER_SITE_GRANT_ORIGIN_CHARS,
  browserSiteGrantOrigin,
} from "@stll/api-contract/browser-site-grants";
import { BROWSER_SITE_NOTE_REFUSAL_CODE } from "@stll/api-contract/browser-site-notes";

import { personalAccountRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { deleteBrowserSiteNotesForSiteOnTx } from "@/api/lib/chat/browser-site-notes/store";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/**
 * An HTTPS origin as `URL.origin` writes it: ASCII, the host in punycode.
 * `browserSiteGrantOrigin` then reads it as the site it names.
 */
const HTTPS_ORIGIN_TEXT = /^https:\/\/[\x21-\x7E]+$/u;

const config = {
  effect: "write",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: personalAccountRealtimeUpdates,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  query: v.object({
    /** The website's HTTPS origin, as the notes list names it. */
    url: v.pipe(
      v.string(),
      v.maxLength(BROWSER_SITE_GRANT_ORIGIN_CHARS),
      v.regex(HTTPS_ORIGIN_TEXT),
    ),
  }),
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["chatToolGrants"],
  },
} satisfies HandlerConfig;

/**
 * Remove every research note the member keeps for one website, from
 * Settings. Idempotent: a website without notes answers `deleted: 0`.
 */
const deleteBrowserSiteNotesSite = createSafeRootHandler(
  config,
  async function* ({
    query: { url },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const origin = browserSiteGrantOrigin(url);
    if (origin === null) {
      return Result.err(
        new HandlerError({
          code: BROWSER_SITE_NOTE_REFUSAL_CODE.notHttps,
          status: 422,
          message: "Only an HTTPS website has research notes",
        }),
      );
    }
    const owner = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };
    const deleted = yield* Result.await(
      safeDb(async (tx) => {
        // The member's collection lock, shared with their website approvals.
        await withAggregateLock({ tx, aggregate: "chatToolGrants", id: owner });
        return await deleteBrowserSiteNotesForSiteOnTx(tx, {
          origin,
          owner,
          recordAuditEvent,
        });
      }),
    );
    return Result.ok(deleted);
  },
);

export default deleteBrowserSiteNotesSite;
