import { useQuery } from "@tanstack/react-query";

import { useIsDocxEdited } from "@/components/docx/docx-document-status-store";
import { queryView } from "@/lib/query-view.logic";
import { entityOptions } from "@/lib/workspaces/queries/entities";
import type { EntityVersion } from "@/lib/workspaces/queries/entity-versions";
import {
  entityVersionsOptions,
  fieldFileOptions,
} from "@/lib/workspaces/queries/entity-versions";

export type ShownFile = {
  workspaceId: string;
  entityId: string;
  fieldId: string;
};

/** The key of a query that does not run: nothing is on screen. */
const NO_FILE: ShownFile = { workspaceId: "", entityId: "", fieldId: "" };

type VersionAge =
  | { type: "current" }
  /** The document is on its way: nothing is known of its versions yet. */
  | { type: "loading" }
  /** Not the current file as far as is known; its number is on its way. */
  | { type: "unnumbered" }
  /** The document, or the number of a file it does not name, could not be
   * read. */
  | { type: "unreadable"; retry: () => Promise<unknown> }
  | { type: "older"; versionNumber: number; currentVersionNumber: number };

/**
 * How the file on screen stands to the document's current version. A running
 * edit keeps its file: it goes on when someone else saves meanwhile.
 */
const useVersionAge = (shown: ShownFile | null): VersionAge => {
  const { workspaceId, entityId, fieldId } = shown ?? NO_FILE;
  const entity = queryView(
    useQuery({
      ...entityOptions(workspaceId, entityId),
      enabled: shown !== null,
    }),
  );
  const isEdited = useIsDocxEdited({
    workspaceId,
    entityId,
    fileFieldId: fieldId,
  });
  const mayBeOlder =
    shown !== null &&
    entity.type === "items" &&
    !isEdited &&
    !entity.items.fields.some(({ id }) => id === fieldId);
  const file = queryView(
    useQuery(
      fieldFileOptions({
        workspaceId,
        entityId,
        fieldId,
        enabled: mayBeOlder,
      }),
    ),
  );
  if (shown !== null && !isEdited && entity.type === "pending") {
    return { type: "loading" };
  }
  if (shown !== null && !isEdited && entity.type === "error") {
    return { type: "unreadable", retry: entity.retry };
  }
  if (!mayBeOlder) {
    return { type: "current" };
  }
  if (file.type === "error") {
    return { type: "unreadable", retry: file.retry };
  }
  if (file.type !== "items") {
    return { type: "unnumbered" };
  }
  // A version just saved can be on screen before the document names it.
  const { versionNumber } = file.items;
  const { currentVersionNumber } = entity.items;
  return versionNumber < currentVersionNumber
    ? { type: "older", versionNumber, currentVersionNumber }
    : { type: "current" };
};

/**
 * Whether the file on screen is not the current one. False while the document
 * loads and when it or the file's number cannot be read: the server checks a
 * document edit asked for then.
 */
export const useIsOlderVersion = (shown: ShownFile): boolean => {
  const { type } = useVersionAge(shown);
  return type === "older" || type === "unnumbered";
};

/** For a file whose edit no server call opens: false until the document loads. */
export const useIsCurrentVersion = (shown: ShownFile): boolean =>
  useVersionAge(shown).type === "current";

/** The number of the older version on screen, or null. */
export const useOlderVersionNumber = (
  shown: ShownFile | null,
): number | null => {
  const age = useVersionAge(shown);
  return age.type === "older" ? age.versionNumber : null;
};

type OlderVersionLine =
  | { type: "unreadable"; retry: () => Promise<unknown> }
  | {
      type: "older";
      versionNumber: number;
      currentVersionNumber: number;
      action:
        | { type: "none" }
        | { type: "retry"; retry: () => Promise<unknown> }
        | { type: "open"; file: NonNullable<EntityVersion["file"]> };
    };

type UseOlderVersionOptions = ShownFile & {
  filePropertyId: string | undefined;
};

/** What the line above a file says about its version, or null for no line. */
export const useOlderVersion = ({
  filePropertyId,
  ...shown
}: UseOlderVersionOptions): OlderVersionLine | null => {
  const age = useVersionAge(shown);
  const { workspaceId, entityId } = shown;
  const list = queryView(
    useQuery({
      ...entityVersionsOptions({ workspaceId, entityId, filePropertyId }),
      enabled: age.type === "older",
    }),
  );
  if (age.type === "unreadable") {
    return age;
  }
  if (age.type !== "older") {
    return null;
  }
  if (list.type === "error") {
    return { ...age, action: { type: "retry", retry: list.retry } };
  }
  if (list.type !== "items") {
    return { ...age, action: { type: "none" } };
  }
  const current = list.items.versions.find(
    ({ versionNumber }) => versionNumber === age.currentVersionNumber,
  );
  // A list read before the current version was saved.
  if (current === undefined) {
    return { ...age, action: { type: "retry", retry: list.retry } };
  }
  const { file } = current;
  return {
    ...age,
    action: file ? { type: "open", file } : { type: "none" },
  };
};
