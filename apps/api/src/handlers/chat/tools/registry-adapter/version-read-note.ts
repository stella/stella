import { panic, Result } from "better-result";

import { versionForRead } from "@/api/lib/entity-versions/shown-version";
import type {
  CurrentVersionRead,
  ShownVersion,
} from "@/api/lib/entity-versions/shown-version";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import {
  brandPersistedEntityId,
  brandPersistedEntityVersionId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";
import type { McpRequestResources } from "@/api/mcp/context";

import type {
  RegistryReadToolName,
  RegistryWriteToolName,
} from "./ref-field-map";

/** The key the version a read answered from rides under beside its payload. */
const CHAT_VERSION_READ_KEY = "versionRead";

export const withVersionRead = (
  payload: unknown,
  note: string | undefined,
): unknown =>
  note === undefined || !isRecord(payload)
    ? payload
    : { ...payload, [CHAT_VERSION_READ_KEY]: note };

type DescribeVersionReadOptions = {
  /** The arguments the read ran with, real ids included. */
  args: Record<string, unknown>;
  context: Pick<McpRequestResources, "scopedDb" | "shownVersion">;
  /** The read's own answer, real ids included. */
  data?: unknown;
  toolName: RegistryReadToolName | RegistryWriteToolName;
};

const versionName = (versionNumber: number, isCurrent: boolean) =>
  `version ${versionNumber} (${isCurrent ? "the current one" : "not the current one"})`;

/** The answer with the list of versions also carries the current version's
 *  processing states. */
const onScreenNote = (shown: ShownVersion, withVersions: boolean) =>
  shown.type === "unavailable"
    ? undefined
    : `This is ${versionName(shown.versionNumber, shown.type === "current")}, the one on the user's screen.${withVersions ? " Its contentState and searchIndexState are the current version's; citations are left out." : ""}`;

/** A review reads the version that is current when it starts. */
const reviewNote = ({
  args,
  shown,
  toolName,
}: Pick<DescribeVersionReadOptions, "args"> & {
  shown: ShownVersion | undefined;
  toolName: "read_document_review" | "run_document_review" | "run_playbook";
}) => {
  if (shown === undefined || shown.type === "current") {
    return undefined;
  }
  const covered =
    toolName === "run_playbook"
      ? shown.workspaceId === args["matter_id"]
      : shown.entityId === args["document_id"];
  return covered
    ? "A review covers the version that was current when it started, not the one on the user's screen."
    : undefined;
};

/** The document a call reads one version of, and which one it asks for. */
const askedVersion = ({
  args: { document_id: documentId, version_id: versionId },
  shownVersion,
  toolName,
}: Pick<DescribeVersionReadOptions, "args" | "toolName"> &
  Pick<McpRequestResources, "shownVersion">) =>
  typeof documentId === "string" &&
  (toolName === "read_content_across_matters" ||
    toolName === "read_document" ||
    toolName === "reformat_into_template_download" ||
    toolName === "reformat_into_template")
    ? {
        documentId,
        asked: versionForRead({
          entityId: documentId,
          namedVersionId: typeof versionId === "string" ? versionId : undefined,
          shownVersion,
        }),
      }
    : undefined;

type ReportShownVersionReadOptions = Pick<
  DescribeVersionReadOptions,
  "args" | "toolName"
> & {
  context: Pick<McpRequestResources, "onShownVersionRead" | "shownVersion">;
};

/** Tells the turn that a call which succeeded read the version on screen. */
export const reportShownVersionRead = ({
  args,
  context: { onShownVersionRead, shownVersion },
  toolName,
}: ReportShownVersionReadOptions) => {
  const asked = askedVersion({ args, shownVersion, toolName })?.asked;
  if (
    asked?.type === "shown" ||
    (asked?.type === "named" &&
      shownVersion?.type === "earlier" &&
      shownVersion.versionId === asked.versionId)
  ) {
    onShownVersionRead?.();
  }
};

/**
 * Names the version a read of a document answered from, when that is not
 * simply its current one: the version on screen, or one the call named. The
 * note says which of the two it was, so a version read for a comparison is
 * never taken for the one on screen.
 */
export const describeVersionRead = async ({
  args,
  context,
  data,
  toolName,
}: DescribeVersionReadOptions): Promise<
  Result<string | undefined, ChatToolError>
> => {
  const { shownVersion } = context;
  if (toolName === "search_across_matters") {
    return Result.ok(searchNote(data, shownVersion));
  }
  if (
    toolName === "read_document_review" ||
    toolName === "run_document_review" ||
    toolName === "run_playbook"
  ) {
    return Result.ok(reviewNote({ args, shown: shownVersion, toolName }));
  }
  const read = askedVersion({ args, shownVersion, toolName });
  if (read === undefined) {
    return Result.ok(undefined);
  }
  const { asked, documentId } = read;
  switch (asked.type) {
    // Only the read itself knows which one that was (`recordCurrentVersion`).
    case "current":
      return Result.ok(undefined);
    case "shown":
      return Result.ok(
        onScreenNote(asked.version, args["include_versions"] === true),
      );
    case "named":
      return await namedNote({
        baseVersionId: args["compare_with_version_id"],
        context,
        documentId,
        versionId: asked.versionId,
      });
    default:
      asked satisfies never;
      return panic(`Unhandled version choice: ${String(asked)}`);
  }
};

const unnamed = (cause: unknown) =>
  new ChatToolError({
    kind: "transient",
    message: "The version that was read could not be named. Try again.",
    cause,
  });

/** Keeps which current version a call answered from, as its read reports it. */
export const recordCurrentVersion = <
  TContext extends Pick<
    McpRequestResources,
    "onCurrentVersionRead" | "shownVersion"
  >,
>(
  context: TContext,
) => {
  let read: CurrentVersionRead | undefined;
  return {
    context: {
      ...context,
      onCurrentVersionRead: (current: CurrentVersionRead) => {
        read = current;
      },
    },
    /**
     * A version saved while the turn runs (by this chat's own edit or by
     * someone else) is what a read of the current version answers from: it is
     * named, so it never passes for the one the question was asked on.
     */
    savedSinceNote: () => {
      const { shownVersion: shown } = context;
      return read === undefined ||
        shown?.type !== "current" ||
        shown.entityId !== read.entityId ||
        shown.versionId === read.versionId
        ? undefined
        : `This is ${versionName(read.versionNumber, true)}, saved after the question was asked with version ${shown.versionNumber} on screen.`;
    },
  };
};

/** Search finds a document by its current text, whatever is on screen. */
const searchNote = (data: unknown, shown: ShownVersion | undefined) => {
  if (
    shown === undefined ||
    shown.type === "current" ||
    !isRecord(data) ||
    !Array.isArray(data["hits"])
  ) {
    return undefined;
  }
  const found = data["hits"].some(
    (hit) => isRecord(hit) && hit["documentId"] === shown.entityId,
  );
  return found
    ? "The hit in the document on the user's screen is from its current version, not from the version on screen."
    : undefined;
};

const namedNote = async ({
  baseVersionId,
  context: { scopedDb, shownVersion },
  documentId,
  versionId,
}: {
  baseVersionId: unknown;
  context: DescribeVersionReadOptions["context"];
  documentId: string;
  versionId: string;
}): Promise<Result<string | undefined, ChatToolError>> => {
  const wanted = [
    ...(typeof baseVersionId === "string" ? [baseVersionId] : []),
    versionId,
  ].map(brandPersistedEntityVersionId);
  const read = await Result.tryPromise({
    try: async () =>
      await scopedDb((tx) =>
        tx.query.entityVersions.findMany({
          where: {
            id: { in: wanted },
            entityId: { eq: brandPersistedEntityId(documentId) },
            deletedAt: { isNull: true },
          },
          columns: { id: true, versionNumber: true },
          with: { entity: { columns: { currentVersionId: true } } },
          limit: wanted.length,
        }),
      ),
    catch: unnamed,
  });
  const linked =
    shownVersion === undefined ||
    shownVersion.type === "unavailable" ||
    shownVersion.entityId !== documentId
      ? "its current version"
      : `version ${shownVersion.versionNumber}`;
  return read.map((rows) => {
    const names = wanted.flatMap((id) => {
      const row = rows.find((candidate) => candidate.id === id);
      return row?.entity
        ? [versionName(row.versionNumber, row.entity.currentVersionId === id)]
        : [];
    });
    return names.length === 0
      ? undefined
      : `Read as asked: ${names.join(" compared with ")}. A link to this document opens ${linked}: name any other version in words, without a link.`;
  });
};
