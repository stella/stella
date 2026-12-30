import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  matchesMatterReferencePattern,
  renderMatterReference,
} from "@stll/api-contract/matter-reference";
import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";
import {
  CONTACT_TYPES,
  WORKSPACE_CONTACT_ROLES,
} from "@stll/api-contract/workspace-contacts";
import type { WorkspaceContactRole } from "@stll/api-contract/workspace-contacts";
import { WORKSPACE_STATUSES } from "@stll/api-contract/workspace-status";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError, PutIntent } from "@/state/api-request";

/** One matter's own REST route, as the web's matter info reads it. */
const matterPath = (matterId: string) =>
  `/v1/workspaces/${encodeURIComponent(matterId)}` as const;

type MatterRequest = {
  readonly fetch: Fetch;
  readonly matterId: string;
  readonly source: AccessTokenSource;
};

const matterDetailSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  name: v.string(),
  reference: v.string(),
  color: v.nullish(v.string()),
  status: v.picklist(WORKSPACE_STATUSES),
  leadUserId: v.nullish(v.string()),
  client: v.nullish(
    v.object({
      id: v.pipe(v.string(), v.minLength(1)),
      type: v.picklist(CONTACT_TYPES),
      displayName: v.string(),
    }),
  ),
  /**
   * How many document versions carry the matter's number in a stamp, which
   * a new number cannot rewrite.
   */
  stampedVersionCount: v.number(),
});

export type MatterDetail = v.InferOutput<typeof matterDetailSchema>;

/** What the matter's info screen shows of it. */
export const readMatter = async ({
  fetch,
  matterId,
  source,
}: MatterRequest): Promise<Result<MatterDetail, ApiError>> =>
  await requestApi({
    fetch,
    path: matterPath(matterId),
    schema: matterDetailSchema,
    source,
  });

/**
 * One change to a matter, as the web's matter info makes them: a field at a
 * time. A new client is sent with the one it replaces, so a client someone
 * else changed meanwhile is not overwritten.
 */
export type MatterChange =
  | { readonly type: "name"; readonly value: string }
  | { readonly type: "reference"; readonly value: string }
  | { readonly type: "leadUserId"; readonly value: string | null }
  | {
      readonly type: "clientId";
      readonly value: string;
      readonly expectedClientId: string | null;
    };

/** The body of the matter update for `change`. */
export const matterChangeBody = (change: MatterChange) => {
  switch (change.type) {
    case "name":
      return { name: change.value };
    case "reference":
      return { reference: change.value };
    case "leadUserId":
      return { leadUserId: change.value };
    case "clientId":
      return {
        clientId: change.value,
        expectedClientId: change.expectedClientId,
      };
    default:
      change satisfies never;
      return panic(`Unhandled matter change: ${String(change)}`);
  }
};

const emptySchema = v.looseObject({});

export const updateMatter = async ({
  change,
  ...request
}: MatterRequest & {
  readonly change: MatterChange;
}): Promise<Result<void, ApiError>> =>
  await Result.gen(async function* () {
    yield* Result.await(
      requestApi({
        body: matterChangeBody(change),
        fetch: request.fetch,
        path: matterPath(request.matterId),
        schema: emptySchema,
        source: request.source,
      }),
    );
    return Result.ok(undefined);
  });

/** A matter's state change that takes no fields. */
const matterAction = async (
  { fetch, matterId, source }: MatterRequest,
  action: "archive" | "unarchive",
): Promise<Result<void, ApiError>> =>
  await Result.gen(async function* () {
    yield* Result.await(
      requestApi({
        body: {},
        fetch,
        path: `${matterPath(matterId)}/${action}`,
        schema: emptySchema,
        source,
      }),
    );
    return Result.ok(undefined);
  });

/** Closes the matter to changes; nothing in it is deleted. */
export const archiveMatter = async (request: MatterRequest) =>
  await matterAction(request, "archive");

/** Opens an archived matter to changes again. */
export const unarchiveMatter = async (request: MatterRequest) =>
  await matterAction(request, "unarchive");

const matterEndingTextSchema = v.object({
  /** Stands for exactly these changes; others need a new answer. */
  confirmation: v.string(),
  documents: v.number(),
  lost: v.object({
    own: v.boolean(),
    names: v.array(v.string()),
    others: v.number(),
  }),
});

/** Whose unpublished changes a matter's deletion would end. */
export type MatterEndingText = v.InferOutput<typeof matterEndingTextSchema>;

/** The question before a matter is deleted; null when there are none. */
export const readMatterEndingText = async ({
  fetch,
  matterId,
  source,
}: MatterRequest): Promise<Result<MatterEndingText | null, ApiError>> =>
  await Result.gen(async function* () {
    const { endingText } = yield* Result.await(
      requestApi({
        body: { type: "matter" },
        fetch,
        path: `/v1/entities/${encodeURIComponent(matterId)}/ending-text`,
        schema: v.object({ endingText: v.nullable(matterEndingTextSchema) }),
        source,
      }),
    );
    return Result.ok(endingText);
  });

const UNSAVED_TEXT_CODE = "unsaved_text_would_end" satisfies ApiRefusalCode;

/** "ask-again": changes nobody was asked about; nothing was deleted. */
export type MatterDeletion = "deleted" | "ask-again";

/** Deletes the matter and everything in it. */
export const deleteMatter = async ({
  confirmedUnsavedText,
  fetch,
  matterId,
  source,
}: MatterRequest & {
  /** The answer to the question, if there was one. */
  readonly confirmedUnsavedText: string | undefined;
}): Promise<Result<MatterDeletion, ApiError>> => {
  const deleted = await requestApi({
    ...(confirmedUnsavedText === undefined
      ? {}
      : { body: { confirmedUnsavedText } }),
    fetch,
    method: "DELETE",
    path: matterPath(matterId),
    schema: emptySchema,
    source,
  });
  if (Result.isOk(deleted)) {
    return Result.ok("deleted");
  }
  const { error } = deleted;
  return error._tag === "ApiRequestError" && error.code === UNSAVED_TEXT_CODE
    ? Result.ok("ask-again")
    : Result.err(error);
};

const duplicatedSchema = v.object({
  workspaceId: v.pipe(v.string(), v.minLength(1)),
});

/**
 * Copies the matter into a new one with its client, members, parties and
 * views, and with `includeContent` its documents and tasks too. Resolves to
 * the copy's id.
 */
export const duplicateMatter = async ({
  includeContent,
  ...request
}: MatterRequest & {
  readonly includeContent: boolean;
}): Promise<Result<string, ApiError>> =>
  await Result.gen(async function* () {
    const { workspaceId } = yield* Result.await(
      requestApi({
        body: { includeContent },
        fetch: request.fetch,
        path: `${matterPath(request.matterId)}/duplicate`,
        schema: duplicatedSchema,
        source: request.source,
      }),
    );
    return Result.ok(workspaceId);
  });

/** Shares the matter with one more person of the organization. */
export const addMatterMember = async ({
  userId,
  ...request
}: MatterRequest & {
  readonly userId: string;
}): Promise<Result<void, ApiError>> =>
  await Result.gen(async function* () {
    yield* Result.await(
      requestApi({
        body: { userId },
        fetch: request.fetch,
        method: "PUT",
        path: `${matterPath(request.matterId)}/members` as const,
        schema: emptySchema,
        source: request.source,
      }),
    );
    return Result.ok(undefined);
  });

/**
 * Takes the matter away from one member. Their open work on it is left
 * unassigned, as on the web; the server refuses to remove the last member.
 */
export const removeMatterMember = async ({
  userId,
  ...request
}: MatterRequest & {
  readonly userId: string;
}): Promise<Result<void, ApiError>> =>
  await Result.gen(async function* () {
    yield* Result.await(
      requestApi({
        fetch: request.fetch,
        method: "DELETE",
        path: `${matterPath(request.matterId)}/members/${encodeURIComponent(userId)}`,
        schema: emptySchema,
        source: request.source,
      }),
    );
    return Result.ok(undefined);
  });

const partySchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  role: v.picklist(WORKSPACE_CONTACT_ROLES),
  contact: v.object({
    id: v.pipe(v.string(), v.minLength(1)),
    type: v.picklist(CONTACT_TYPES),
    displayName: v.string(),
  }),
});

export type MatterParty = v.InferOutput<typeof partySchema>;

const partiesResponseSchema = v.object({ contacts: v.array(partySchema) });

/** The matter's parties besides its client, each in their role. */
export const listMatterParties = async ({
  fetch,
  matterId,
  source,
}: MatterRequest): Promise<Result<MatterParty[], ApiError>> =>
  await Result.gen(async function* () {
    const { contacts } = yield* Result.await(
      requestApi({
        fetch,
        path: `${matterPath(matterId)}/contacts`,
        schema: partiesResponseSchema,
        source,
      }),
    );
    return Result.ok(contacts);
  });

/**
 * Links an address-book contact to the matter in `role`. `intent` names
 * the write, so pressing again after a lost answer links it once.
 */
export const addMatterParty = async ({
  contactId,
  intent,
  role,
  ...request
}: MatterRequest & {
  readonly contactId: string;
  readonly intent: PutIntent;
  readonly role: WorkspaceContactRole;
}): Promise<Result<void, ApiError>> =>
  await Result.gen(async function* () {
    yield* Result.await(
      requestApi({
        body: { contactId, role },
        fetch: request.fetch,
        intent,
        method: "PUT",
        path: `${matterPath(request.matterId)}/contacts` as const,
        schema: emptySchema,
        source: request.source,
      }),
    );
    return Result.ok(undefined);
  });

/** Unlinks one party from the matter; the contact stays in the address book. */
export const removeMatterParty = async ({
  partyId,
  ...request
}: MatterRequest & {
  readonly partyId: string;
}): Promise<Result<void, ApiError>> =>
  await Result.gen(async function* () {
    yield* Result.await(
      requestApi({
        fetch: request.fetch,
        method: "DELETE",
        path: `${matterPath(request.matterId)}/contacts/${encodeURIComponent(partyId)}`,
        schema: emptySchema,
        source: request.source,
      }),
    );
    return Result.ok(undefined);
  });

const matterNumberingSchema = v.object({
  matterNumberPattern: v.pipe(v.string(), v.minLength(1)),
  matterNumberPadding: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

/** The organization's matter-number convention: its pattern and padding. */
export type MatterNumbering = {
  readonly pattern: string;
  readonly padding: number;
};

/**
 * The convention new matter numbers follow, which the number field's hint
 * checks a typed number against, as the web's does.
 */
export const readMatterNumbering = async ({
  fetch,
  source,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
}): Promise<Result<MatterNumbering, ApiError>> =>
  await Result.gen(async function* () {
    const read = yield* Result.await(
      requestApi({
        fetch,
        path: "/v1/workspaces/matter-numbering",
        schema: matterNumberingSchema,
        source,
      }),
    );
    return Result.ok({
      pattern: read.matterNumberPattern,
      padding: read.matterNumberPadding,
    });
  });

/**
 * What the number hint says of `typed`: the convention's example, and
 * whether the typed number departs from it. An empty field departs from
 * nothing.
 */
export const matterNumberHint = (
  typed: string,
  numbering: MatterNumbering,
  { now, timeZone }: { readonly now: Date; readonly timeZone: string },
): { readonly example: string; readonly departs: boolean } => {
  const trimmed = typed.trim();
  return {
    example: renderMatterReference({
      now,
      padding: numbering.padding,
      pattern: numbering.pattern,
      seq: 1,
      timeZone,
    }),
    departs:
      trimmed !== "" &&
      !matchesMatterReferencePattern(
        trimmed,
        numbering.pattern,
        numbering.padding,
      ),
  };
};
