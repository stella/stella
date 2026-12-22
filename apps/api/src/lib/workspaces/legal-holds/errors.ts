import { panic, TaggedError } from "better-result";

import type {
  LEGAL_HOLD_ACTIVE,
  LegalHoldView,
} from "@stll/api-contract/legal-holds";

import type { SafeId } from "@/api/lib/branded-types";

/**
 * Who a hold is shown to, resolved from the request's authority by
 * `legalHoldViewer` (projection.ts). A request without a member identity (a
 * token route, a transport that does not carry the caller) is `unidentified`
 * and never reads a reason.
 */
export type LegalHoldViewer =
  | { type: "member"; userId: SafeId<"user">; managesHolds: boolean }
  | { type: "unidentified" };

export const UNIDENTIFIED_LEGAL_HOLD_VIEWER = {
  type: "unidentified",
} as const satisfies LegalHoldViewer;

type LegalHoldRecordFields = {
  id: SafeId<"legalHold">;
  scope: "matter" | "entity";
  /**
   * Null for a hold on a document the transaction's member cannot read: the
   * hold still refuses, and nothing names the matter it is in.
   */
  workspaceId: SafeId<"workspace"> | null;
  entityId: SafeId<"entity"> | null;
  placedAt: Date;
  placedBy: string;
  reason: string;
};

/**
 * An active hold as the server read it. The reason and the placer are private
 * fields: no serializer, log or error report reaches them, and the only way
 * out is `view`, which decides who may read the reason.
 */
export class LegalHoldRecord {
  readonly id: SafeId<"legalHold">;
  readonly scope: "matter" | "entity";
  readonly workspaceId: SafeId<"workspace"> | null;
  readonly entityId: SafeId<"entity"> | null;
  readonly placedAt: Date;
  readonly #placedBy: string;
  readonly #reason: string;

  constructor(fields: LegalHoldRecordFields) {
    this.id = fields.id;
    this.scope = fields.scope;
    this.workspaceId = fields.workspaceId;
    this.entityId = fields.entityId;
    this.placedAt = fields.placedAt;
    this.#placedBy = fields.placedBy;
    this.#reason = fields.reason;
  }

  /**
   * Organization owners and administrators, and the member who placed the
   * hold, read its reason. Every other viewer sees the hold without it.
   */
  readableBy(viewer: LegalHoldViewer): boolean {
    switch (viewer.type) {
      case "unidentified":
        return false;
      case "member":
        return viewer.managesHolds || viewer.userId === this.#placedBy;
      default:
        viewer satisfies never;
        return panic("Unknown legal hold viewer");
    }
  }

  /** The one projection of a hold to a client. */
  view(viewer: LegalHoldViewer): LegalHoldView {
    const base = {
      id: this.id,
      scope: this.scope,
      workspaceId: this.workspaceId,
      entityId: this.entityId,
      placedAt: this.placedAt.toISOString(),
    };
    return this.readableBy(viewer)
      ? { ...base, reasonAccess: "granted", reason: this.#reason }
      : { ...base, reasonAccess: "restricted" };
  }
}

/** An active hold a refusal names; clients see it only through its `view`. */
export type HoldSummary = LegalHoldRecord;

export class LegalHoldActiveError extends TaggedError("LegalHoldActiveError")<{
  message: string;
  code: typeof LEGAL_HOLD_ACTIVE;
  holds: HoldSummary[];
}> {}
