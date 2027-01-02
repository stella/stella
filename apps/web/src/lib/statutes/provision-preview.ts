import { queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import type { ProvisionAbsence } from "@stll/legal-ast/provision-preview";

import { api } from "@/lib/api";
import { isPublicLawMiss, unwrapPublicLawResponse } from "@/lib/public-law-api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export type ProvisionPreviewKey = {
  /** The provision heading's anchor: what the wording is filed under. */
  anchor: string;
  /** The subdivision the citation named, when it named one. */
  citedAnchor: string | undefined;
  /** ISO day the provision is read for. */
  day: string;
  documentId: string;
};

/** A whole provision in one consolidation, addressed by its heading anchor. */
export type ProvisionInVersionKey = {
  anchor: string;
  /** ISO day the provision is read for. */
  day: string;
  documentId: string;
};

const provisionPreviewKeys = {
  all: ["statutes", "provision-preview"],
  byAnchor: (key: ProvisionPreviewKey) => [
    ...provisionPreviewKeys.all,
    {
      anchor: key.anchor,
      citedAnchor: key.citedAnchor,
      day: key.day,
      documentId: key.documentId,
    },
  ],
  inVersion: (key: ProvisionInVersionKey) => [
    ...provisionPreviewKeys.all,
    "in-version",
    { anchor: key.anchor, day: key.day, documentId: key.documentId },
  ],
};

const PROVISION_PREVIEW_ACTION = "readPublicProvisionPreview";

/**
 * What the API answers after looking in the structure and not finding the
 * provision, with the words it knows to be missing; null for any other miss,
 * which says nothing about the provision.
 */
const absenceIn = ({
  basis,
  otherGaps: gaps = [],
  reason,
}: {
  reason?: string;
  basis?: { read: string };
  otherGaps?: ProvisionAbsence["gaps"];
}): ProvisionAbsence | null => {
  if (basis?.read !== "provision") {
    return null;
  }
  return {
    type: reason === "unknown_section" ? "absent" : "unknown",
    gaps,
  };
};

/**
 * One provision read in one consolidation: its wording, what the
 * consolidation says of it when it does not print it (`ProvisionAbsence`), or
 * `unavailable`, which says nothing about the provision.
 */
const requestProvision = async (
  key: ProvisionPreviewKey,
  signal: AbortSignal,
) => {
  const response = await api.law
    .statutes({ documentId: toSafeId<"legislationDocument">(key.documentId) })
    .provisions({ anchor: key.anchor })
    .preview.get({
      query: {
        asOf: key.day,
        ...(key.citedAnchor === undefined
          ? {}
          : { citedAnchor: key.citedAnchor }),
      },
      fetch: { signal },
    });

  if (
    response.error &&
    isPublicLawMiss(response.error, PROVISION_PREVIEW_ACTION)
  ) {
    const { value } = response.error;
    const absence =
      typeof value === "object" && value !== null && "basis" in value
        ? absenceIn(value)
        : null;
    return absence ?? ({ type: "unavailable", error: response.error } as const);
  }

  return {
    type: "wording",
    wording: unwrapPublicLawResponse(response, PROVISION_PREVIEW_ACTION),
  } as const;
};

/**
 * The wording one citation points at, without the statute around it, or null
 * when there is no wording to show: that consolidation does not carry the
 * provision, or its structure could not be looked in. Null says only that
 * the wording is unavailable, never that the provision is absent.
 *
 * A decision's own provision list already carries the wording of every
 * reference it states, so this reads the few a page could not carry: a
 * reference past that page's ceiling on consolidations, or a provision
 * reached from somewhere other than a decision.
 */
const readProvisionPreview = async (
  key: ProvisionPreviewKey,
  signal: AbortSignal,
) => {
  const read = await requestProvision(key, signal);
  return read.type === "wording" ? read.wording : null;
};

/**
 * The same read for a comparison, which has to know why there is no wording:
 * the provision is not in that consolidation, or may be in what is missing.
 */
const readProvisionInVersion = async (
  { anchor, day, documentId }: ProvisionInVersionKey,
  signal: AbortSignal,
) => {
  const read = await requestProvision(
    { anchor, citedAnchor: undefined, day, documentId },
    signal,
  );
  switch (read.type) {
    case "wording":
    case "absent":
    case "unknown":
      return read;
    case "unavailable":
      // Raises the classified failure: the provision was not checked.
      unwrapPublicLawResponse(
        { data: null, error: read.error },
        PROVISION_PREVIEW_ACTION,
      );
      return panic("A missed provision read raised no failure");
    default:
      read satisfies never;
      return panic("Unhandled provision read");
  }
};

export type ProvisionInVersion = Awaited<
  ReturnType<typeof readProvisionInVersion>
>;

/** Public law, which no write of this client changes. */
export const provisionPreviewOptions = (key: ProvisionPreviewKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: provisionPreviewKeys.byAnchor(key),
      queryFn: async ({ signal }) => await readProvisionPreview(key, signal),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

/** A provision's wording in one consolidation, or why there is none. */
export const provisionInVersionOptions = (key: ProvisionInVersionKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: provisionPreviewKeys.inVersion(key),
      queryFn: async ({ signal }) => await readProvisionInVersion(key, signal),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );
