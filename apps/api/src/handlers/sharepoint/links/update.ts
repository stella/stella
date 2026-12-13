import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_KEEPER,
  SHAREPOINT_REFUSAL_CODE,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE } from "@stll/api-contract/sharepoint-access";

import { sharepointConnections, sharepointFileLinks } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { entityRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  type AccessWarningOutcome,
  confirmAccessWarningSchema,
  sharepointAccessWarning,
} from "@/api/handlers/sharepoint/access-warning";
import {
  assertSharepointConnectionEnabled,
  requireSharepointSync,
} from "@/api/handlers/sharepoint/enablement";
import {
  currentLinkKeeper,
  type DocumentLink,
  keepLinkUpToDate,
  linkModeAuditEvent,
  linkStatusAuditEvent,
  readDocumentLink,
} from "@/api/handlers/sharepoint/file-links";
import {
  documentLinkView,
  notLinkedError,
} from "@/api/handlers/sharepoint/links/link-view";
import { sharepointNotConnectedError } from "@/api/handlers/sharepoint/session";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { grantedCapabilities } from "@/api/lib/auth/microsoft365/capabilities";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const requestBody = v.variant("mode", [
  v.strictObject({
    mode: v.pipe(
      v.literal(SHAREPOINT_FILE_LINK_MODE.snapshot),
      v.description("Stop keeping the document up to date"),
    ),
  }),
  v.strictObject({
    mode: v.pipe(
      v.literal(SHAREPOINT_FILE_LINK_MODE.synced),
      v.description("Keep the document up to date with its SharePoint file"),
    ),
    keptBy: v.optional(
      v.pipe(
        v.picklist(Object.values(SHAREPOINT_LINK_KEEPER)),
        v.description(
          "current (the default) leaves the member who keeps the file up to " +
            "date now, or makes it the caller when nobody does; caller takes " +
            "it over, so new versions are read with the caller's Microsoft " +
            "account",
        ),
      ),
      SHAREPOINT_LINK_KEEPER.current,
    ),
    confirmAccessWarning: confirmAccessWarningSchema,
  }),
]);

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Choose whether a document imported from SharePoint is kept up to " +
    "date. synced checks the file in the background with the Microsoft " +
    "account of the member who keeps it and adds each new SharePoint " +
    "version as a document version; snapshot stops that. Returns the link " +
    "as sharepoint.links.get does. When the organization asks members to " +
    "confirm who can read files from SharePoint and anyone else can open " +
    "the matter, turning synced on changes nothing and returns " +
    `${SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE} unless confirmAccessWarning is set.`,
  permissions: { workspace: ["read"], entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: entityRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: false,
  },
  params: v.strictObject({
    workspaceId: resourceIdSchema("workspace"),
    entityId: resourceIdSchema("entity"),
  }),
  body: requestBody,
  aggregateMutation: {
    type: "independent",
    reason:
      "Changes one link row only if its generation is the one read, and records its audit events in the same transaction; a concurrent change makes it refuse with sharepoint_link_changed.",
  },
} satisfies WorkspaceHandlerConfig;

type SetModeOptions = {
  tx: Transaction;
  link: DocumentLink;
  workspaceId: SafeId<"workspace">;
  recordAuditEvent: AuditRecorder;
};

/**
 * Makes a link a snapshot. A snapshot is never checked, so it carries no
 * schedule and is in sync with the bytes the document holds. Returns false
 * when the link moved on since it was read.
 */
const makeSnapshot = async ({
  tx,
  link,
  workspaceId,
  recordAuditEvent,
}: SetModeOptions): Promise<boolean> => {
  const snapshot = {
    mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
    syncUserId: null,
    nextCheckAt: null,
  };
  if (link.status === SHAREPOINT_FILE_LINK_STATUS.inSync) {
    const updated = await tx
      .update(sharepointFileLinks)
      .set({
        ...snapshot,
        generation: link.generation + 1,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(sharepointFileLinks.id, link.id),
          eq(sharepointFileLinks.workspaceId, workspaceId),
          eq(sharepointFileLinks.generation, link.generation),
        ),
      )
      .returning({ id: sharepointFileLinks.id });
    if (updated.length === 0) {
      return false;
    }
  } else {
    const moved = await transition({
      tx,
      spec: TRANSITIONS.sharepointFileLinks,
      id: link.id,
      options: {
        from: [link.status],
        to: SHAREPOINT_FILE_LINK_STATUS.inSync,
        fence: link.generation,
        nextFence: link.generation + 1,
        set: {
          ...snapshot,
          seenEtag: null,
          seenAt: null,
          observedAt: null,
          failureCode: null,
        },
      },
      recordTransitionAuditEvent: async (auditTx) => {
        await recordAuditEvent(
          auditTx,
          linkStatusAuditEvent({
            workspaceId,
            entityId: link.entityId,
            linkId: link.id,
            from: link.status,
            to: SHAREPOINT_FILE_LINK_STATUS.inSync,
          }),
        );
      },
    });
    if (moved.type === "stale") {
      return false;
    }
  }
  await recordAuditEvent(
    tx,
    linkModeAuditEvent({
      workspaceId,
      entityId: link.entityId,
      linkId: link.id,
      mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
      syncUserId: null,
    }),
  );
  return true;
};

const reconnectFirst = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.reconnectRequired,
    message:
      "Keeping a file up to date needs your Microsoft account reconnected",
    hint: "Reconnect your Microsoft account in the SharePoint settings, then send this again.",
  });

const fileReadConsentRequired = () =>
  new HandlerError({
    status: 403,
    code: SHAREPOINT_REFUSAL_CODE.accessDenied,
    message:
      "Keeping a file up to date needs file-read access on your Microsoft account",
    hint: "Grant file-read access to your Microsoft account in SharePoint settings, then send this again.",
  });

/** Why the member's Microsoft account cannot read files now, if it cannot. */
const connectionRefusal = async (
  tx: Transaction,
  {
    organizationId,
    userId,
  }: { organizationId: SafeId<"organization">; userId: SafeId<"user"> },
): Promise<HandlerError | null> => {
  const rows = await tx
    .select({
      status: sharepointConnections.status,
      scope: sharepointConnections.scope,
    })
    .from(sharepointConnections)
    .where(
      and(
        eq(sharepointConnections.organizationId, organizationId),
        eq(sharepointConnections.userId, userId),
      ),
    )
    .limit(1);
  const connection = rows.at(0);
  if (connection === undefined) {
    return sharepointNotConnectedError();
  }
  switch (connection.status) {
    case "connected":
      if (connection.scope === null) {
        return reconnectFirst();
      }
      if (!grantedCapabilities(connection.scope).includes("files.read")) {
        return fileReadConsentRequired();
      }
      return null;
    case "reconnect_required":
      return reconnectFirst();
    default:
      connection.status satisfies never;
      return panic("Unhandled SharePoint connection status");
  }
};

const linkChanged = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.linkChanged,
    message: "The SharePoint link changed while this request ran",
    hint: "Read the link with sharepoint.links.get, then send this again.",
  });

const NO_WARNING = { type: "clear" } as const satisfies AccessWarningOutcome;
const NOT_LINKED = Symbol("not-linked");
const LINK_CHANGED = Symbol("link-changed");

const updateSharepointLink = createSafeHandler(
  config,
  async function* ({
    body,
    params: { entityId },
    recordAuditEvent,
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    const organizationId = session.activeOrganizationId;
    yield* Result.await(
      assertSharepointConnectionEnabled({ organizationId, safeDb }),
    );
    if (body.mode === SHAREPOINT_FILE_LINK_MODE.synced) {
      yield* requireSharepointSync();
    }
    const updated = yield* Result.await(
      safeDb(async (tx) => {
        const link = await readDocumentLink(tx, { workspaceId, entityId });
        if (link === null) {
          return NOT_LINKED;
        }
        let mutated = false;
        switch (body.mode) {
          case SHAREPOINT_FILE_LINK_MODE.snapshot:
            if (link.mode !== SHAREPOINT_FILE_LINK_MODE.snapshot) {
              if (
                !(await makeSnapshot({
                  tx,
                  link,
                  workspaceId,
                  recordAuditEvent,
                }))
              ) {
                return LINK_CHANGED;
              }
              mutated = true;
            }
            break;
          case SHAREPOINT_FILE_LINK_MODE.synced: {
            // Only turning it on asks: a document already kept up to date
            // was confirmed when it started following its file.
            const warning =
              link.mode === SHAREPOINT_FILE_LINK_MODE.synced
                ? NO_WARNING
                : await sharepointAccessWarning(tx, {
                    organizationId,
                    workspaceId,
                    callerId: user.id,
                    confirmed: body.confirmAccessWarning === true,
                    subject: { type: "keep_up_to_date", entityId },
                  });
            if (warning.type === "unconfirmed") {
              return warning.refusal;
            }
            const current = await currentLinkKeeper(tx, {
              link,
              organizationId,
              workspaceId,
            });
            const keeper =
              body.keptBy === SHAREPOINT_LINK_KEEPER.caller || current === null
                ? user.id
                : current;
            if (keeper === current) {
              break;
            }
            const refusal =
              keeper === user.id
                ? await connectionRefusal(tx, {
                    organizationId,
                    userId: user.id,
                  })
                : null;
            if (refusal !== null) {
              return refusal;
            }
            if (
              !(await keepLinkUpToDate(tx, {
                link,
                workspaceId,
                keeper,
                recordAuditEvent,
              }))
            ) {
              return LINK_CHANGED;
            }
            if (warning.type === "confirmed") {
              await recordAuditEvent(tx, warning.audit);
            }
            mutated = true;
            break;
          }
          default:
            body satisfies never;
            return panic("Unhandled SharePoint link mode");
        }
        const after = await readDocumentLink(tx, { workspaceId, entityId });
        if (after === null) {
          return NOT_LINKED;
        }
        if (!mutated && after.generation !== link.generation) {
          return LINK_CHANGED;
        }
        return after;
      }),
    );
    if (updated === NOT_LINKED) {
      return Result.err(notLinkedError());
    }
    if (HandlerError.is(updated)) {
      return Result.err(updated);
    }
    if (updated === LINK_CHANGED) {
      return Result.err(linkChanged());
    }
    return Result.ok({ link: documentLinkView(updated) });
  },
);

export default updateSharepointLink;
