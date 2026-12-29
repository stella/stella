/**
 * The contract between the version writer and the write gate an automatic
 * edit of a document passes (applied chat edits, a bilingual run's output).
 * The SharePoint slice implements the gate and the one clearance; the
 * version writer requires a clearance of every automatic edit, and confirms
 * it under the document lock. Callers outside the handlers receive the gate
 * from the composition root.
 */
import { panic, type Result, TaggedError } from "better-result";

import { SHAREPOINT_REFUSAL_CODE } from "@stll/api-contract/sharepoint";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { BufferWriteAuthority } from "@/api/lib/entities/buffer-write-authority";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";

/**
 * The refusals an automatic edit of a synced document answers with. Nothing
 * was written on either side; the message and hint are for the agent, which
 * reports them instead of the edits it made.
 */
export const AGENT_WRITE_REFUSALS = {
  [SHAREPOINT_REFUSAL_CODE.remoteChanged]: {
    message: "The document changed in SharePoint. Nothing was written.",
    hint: "Tell the user; read the document again and retry only when they ask.",
  },
  [SHAREPOINT_REFUSAL_CODE.remoteLocked]: {
    message:
      "The document is open or locked outside the app. Nothing was written.",
    hint: "Ask the user to close it; retry when they ask.",
  },
  [SHAREPOINT_REFUSAL_CODE.writeNotGranted]: {
    message:
      "The user's Microsoft connection does not allow writing files back to SharePoint: the user has not granted file write access, or the organization has turned SharePoint file writes off. Nothing was written.",
    hint: "Ask the user to reconnect their Microsoft account in the app's SharePoint settings and grant file write access, or to ask an organization administrator to allow SharePoint file writes; retry when they ask.",
  },
  [SHAREPOINT_REFUSAL_CODE.localVersionUnsynced]: {
    message:
      "The document has a version that is not in SharePoint yet. Nothing was written.",
    hint: "Ask the user to save the document to SharePoint first; retry when they ask.",
  },
  [SHAREPOINT_REFUSAL_CODE.remoteDeleted]: {
    message:
      "The linked SharePoint file was deleted, moved or unshared. Nothing was written.",
    hint: "Tell the user; they can unlink the document or import the file again.",
  },
  [SHAREPOINT_REFUSAL_CODE.accessDenied]: {
    message:
      "Microsoft denied writing to the SharePoint file. Nothing was written.",
    hint: "Ask the user to get edit access to the file in SharePoint; retry when they ask.",
  },
  [SHAREPOINT_REFUSAL_CODE.quotaExceeded]: {
    message:
      "The SharePoint site has no storage left for the file. Nothing was written.",
    hint: "Ask the user to free storage in SharePoint; retry when they ask.",
  },
  [SHAREPOINT_REFUSAL_CODE.reconnectRequired]: {
    message:
      "The SharePoint connection needs to be reconnected. Nothing was written.",
    hint: "Ask the user to reconnect their Microsoft account in the SharePoint settings; retry when they ask.",
  },
  [SHAREPOINT_REFUSAL_CODE.notConnected]: {
    message:
      "The user has no Microsoft account connected to write the document back to SharePoint. Nothing was written.",
    hint: "Ask the user to connect a Microsoft account in the SharePoint settings; retry when they ask.",
  },
  [SHAREPOINT_REFUSAL_CODE.syncUnavailable]: {
    message:
      "Writing documents back to SharePoint is not available here. Nothing was written.",
    hint: "Tell the user; the document takes automatic edits once it is no longer kept up to date with its SharePoint file.",
  },
  [SHAREPOINT_REFUSAL_CODE.throttled]: {
    message: "Microsoft Graph is throttling requests. Nothing was written.",
    hint: "Tell the user; retry later when they ask.",
  },
  [SHAREPOINT_REFUSAL_CODE.linkChanged]: {
    message:
      "The document's SharePoint link changed while the edit was saved. Nothing was written.",
    hint: "Read the document again; retry only when the user asks.",
  },
} as const satisfies Record<string, { message: string; hint: string }>;

export type AgentWriteRefusalCode = keyof typeof AGENT_WRITE_REFUSALS;

export const isAgentWriteRefusalCode = (
  code: string,
): code is AgentWriteRefusalCode => Object.hasOwn(AGENT_WRITE_REFUSALS, code);

/** The closed codes, for the schemas that carry a refusal. */
export const AGENT_WRITE_REFUSAL_CODES = Object.keys(
  AGENT_WRITE_REFUSALS,
).filter(isAgentWriteRefusalCode);

/** What an automatic edit's refusal tells the agent. */
export type LinkedWriteRefusal =
  /** SharePoint or the link refused; the message and hint are the agent's. */
  | {
      type: "sharepoint";
      code: AgentWriteRefusalCode;
      message: string;
      hint: string;
    }
  /** The document itself refused, as the version writer would. */
  | {
      type: "document";
      code:
        | "current-version-changed"
        | "document-too-large"
        | "edit-session-open"
        | "entity-read-only"
        | "unsaved-shared-edit"
        | "workspace-not-active";
      message: string;
    };

export class LinkedWriteRefusedError extends TaggedError(
  "LinkedWriteRefusedError",
)<{ refusal: LinkedWriteRefusal; message: string }> {}

export const LINKED_WRITE_CLEARANCE = {
  /** No synced link: the version alone records the edit. */
  unlinked: "unlinked",
  /** SharePoint holds the edit; the version and link commit together. */
  uploaded: "uploaded",
} as const;

/** The one write a clearance was issued for. */
export type LinkedWriteTarget = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  expectedCurrentVersionId: SafeId<"entityVersion">;
};

export type LinkedWriteConfirmOptions = LinkedWriteTarget & {
  tx: Transaction;
  /** The version about to be written. */
  entityVersionId: SafeId<"entityVersion">;
  recordAuditEvent: AuditRecorder;
};

export type LinkedWriteSettleOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityVersionId: SafeId<"entityVersion">;
};

/**
 * What the version writer requires of an automatic edit. The private target
 * keeps the type nominal, so no object literal stands in for a clearance; the
 * write gate's own subclass is the only one.
 */
export abstract class LinkedWriteClearance {
  readonly #target: LinkedWriteTarget;

  protected constructor(target: LinkedWriteTarget) {
    this.#target = target;
  }

  /** Whether SharePoint already holds the edit. */
  abstract get type(): (typeof LINKED_WRITE_CLEARANCE)[keyof typeof LINKED_WRITE_CLEARANCE];

  /**
   * Under the document lock, before the version row: whether the write still
   * stands as it was cleared.
   */
  async confirm(options: LinkedWriteConfirmOptions): Promise<boolean> {
    if (
      options.workspaceId !== this.#target.workspaceId ||
      options.entityId !== this.#target.entityId ||
      options.expectedCurrentVersionId !== this.#target.expectedCurrentVersionId
    ) {
      return panic("A linked write clearance was used for another write");
    }
    return await this.confirmCleared(options);
  }

  protected abstract confirmCleared(
    options: LinkedWriteConfirmOptions,
  ): Promise<boolean>;

  /** After the version row, in the same transaction. */
  abstract settle(options: LinkedWriteSettleOptions): Promise<void>;
}

/** Who writes, on whose authority and Microsoft grant. */
export type AgentWriter = {
  safeDb: SafeDb;
  authority: BufferWriteAuthority;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  signal?: AbortSignal | undefined;
};

export type ClearLinkedAgentWriteOptions = {
  writer: AgentWriter;
  entityId: SafeId<"entity">;
  /** The version the edit was made from; the write lands only on it. */
  expectedCurrentVersionId: SafeId<"entityVersion">;
  filePropertyId: SafeId<"property">;
  /** The edited document as the new version will hold it. */
  bytes: Uint8Array;
  now: Date;
};

export type RefreshBeforeAgentEditOptions = {
  writer: AgentWriter;
  entityId: SafeId<"entity">;
  now: Date;
};

export const AGENT_EDIT_REFRESH = {
  /** No synced link, or its file still carries the recorded tag. */
  current: "current",
  /** SharePoint held a newer file; the document took it, or will. */
  refreshed: "refreshed",
  /**
   * SharePoint or the link refused the check; the write meets the same
   * refusal and reports it.
   */
  unchecked: "unchecked",
} as const;

export type AgentEditRefresh =
  (typeof AGENT_EDIT_REFRESH)[keyof typeof AGENT_EDIT_REFRESH];

/** The write gate an automatic edit of a document passes. */
export type LinkedWriteGate = {
  /** Before the agent edits: takes a newer file into the document. */
  refresh: (
    options: RefreshBeforeAgentEditOptions,
  ) => Promise<Result<AgentEditRefresh, HandlerError | SafeDbError>>;
  /** Clears the edited bytes for the version writer, or refuses them. */
  clear: (
    options: ClearLinkedAgentWriteOptions,
  ) => Promise<
    Result<
      LinkedWriteClearance,
      LinkedWriteRefusedError | HandlerError | SafeDbError
    >
  >;
};
