import {
  GLOBAL_SEARCH_RESULT_TYPES,
  type GlobalSearchResultType,
} from "@stll/api-contract";
import {
  convertedDocumentFormatOfMimeType,
  htmlRenderedDocumentFormatOfMimeType,
} from "@stll/api-contract/converted-document-formats";
import { Temporal } from "@stll/time";
import { SEARCH_HIT_DESCENDANT_MARK_CLASS } from "@stll/ui/text-mark";
import { cn } from "@stll/ui/utils";

import type { SearchFilters } from "@/components/search-filters.logic";
import type { TranslationKey } from "@/i18n/types";
import type { EntityKind, GlobalSearchHit } from "@/lib/api-contract";
import type { TimePreset } from "@/lib/search";

export const SEARCH_PREVIEW_CONTENT_CLASS_NAME = cn(
  "text-foreground/90 text-sm leading-6 whitespace-pre-wrap",
  SEARCH_HIT_DESCENDANT_MARK_CLASS,
);
export const SEARCH_PREVIEW_COLUMN_CLASS_NAME =
  "hidden min-h-0 w-[min(var(--search-preview-w,60%),calc(100%-20rem))] min-w-72 shrink-0 flex-col overflow-hidden border-s md:flex";

export const KIND_TRANSLATION_KEYS = {
  matter: "search.kinds.matter",
  contact: "search.kinds.contact",
  "case-law": "search.kinds.caseLaw",
  document: "common.document",
  folder: "common.folder",
  task: "search.kinds.task",
  message: "search.kinds.message",
  link: "search.kinds.link",
  chat: "search.kinds.chat",
} as const satisfies Record<GlobalSearchResultType, TranslationKey>;

export const TIME_PRESET_TRANSLATION_KEYS = {
  day: "search.updatedWithinOptions.day",
  week: "search.updatedWithinOptions.week",
  month: "search.updatedWithinOptions.month",
  year: "search.updatedWithinOptions.year",
} as const satisfies Record<TimePreset, TranslationKey>;

export type FacetBucket = {
  value: string;
  label?: string;
  count: number;
  /** Replaces the bare count when the number needs words to read right. */
  countLabel?: string;
};

export const EMPTY_FACET_BUCKETS: readonly FacetBucket[] = [];
export const EMPTY_SEARCH_HITS: readonly GlobalSearchHit[] = [];
export const EMPTY_SEARCH_PREVIEW_LOCATOR_CANDIDATES: readonly string[] = [];

export const isSearchKindOption = (
  value: string,
): value is GlobalSearchResultType =>
  GLOBAL_SEARCH_RESULT_TYPES.some((type) => type === value);

export const isAvailableSearchKind = (
  type: GlobalSearchResultType,
  includePublicLaw: boolean,
): boolean => type !== "case-law" || includePublicLaw;

/**
 * The non-empty, distinct parts of a result's metadata line. Each part renders
 * in its own isolate, so a name's direction never carries into the date or
 * the editor beside it.
 */
export const compactMeta = (
  parts: readonly (string | null | undefined)[],
): readonly string[] => [
  ...new Set(
    parts.flatMap((part) => {
      const trimmed = part?.trim();
      return trimmed ? [trimmed] : [];
    }),
  ),
];

const MIME_TYPE_LABELS: ReadonlyMap<string, string> = new Map([
  ["application/msword", "DOC"],
  ["application/pdf", "PDF"],
  ["application/vnd.ms-excel", "XLS"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "XLSX"],
  [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "DOCX",
  ],
  ["application/x-msdownload", "EXE"],
  ["image/jpeg", "JPEG"],
  ["image/svg+xml", "SVG"],
  ["message/rfc822", "EML"],
  ["text/markdown", "Markdown"],
  ["text/plain", "TXT"],
]);

/** File-format names read the same in every locale, so none is translated. */
export const formatMimeTypeLabel = (mimeType: string): string => {
  const known =
    MIME_TYPE_LABELS.get(mimeType) ??
    convertedDocumentFormatOfMimeType(mimeType)?.label ??
    htmlRenderedDocumentFormatOfMimeType(mimeType)?.label;
  if (known !== undefined) {
    return known;
  }
  const subtype = mimeType.split("/").at(-1) ?? mimeType;
  const [format = subtype] = subtype.split("+");
  return format.replace(/^(?:vnd\.|x-)/u, "").toUpperCase();
};

export const isoToDateInputValue = (iso: string): string => iso.slice(0, 10);

export const dateInputToIsoStart = (value: string): string =>
  Temporal.PlainDate.from(value)
    .toZonedDateTime({
      plainTime: Temporal.PlainTime.from("00:00"),
      timeZone: "UTC",
    })
    .toInstant()
    .toString({ fractionalSecondDigits: 3 });

export const dateInputToIsoEnd = (value: string): string =>
  Temporal.PlainDate.from(value)
    .toZonedDateTime({
      plainTime: Temporal.PlainTime.from("23:59:59.999"),
      timeZone: "UTC",
    })
    .toInstant()
    .toString({ fractionalSecondDigits: 3 });

export const mergeSelectedBuckets = (
  buckets: FacetBucket[],
  selected: string[],
  getLabel: (value: string) => string,
): FacetBucket[] => {
  const present = new Set(buckets.map((bucket) => bucket.value));
  const missing = selected.flatMap((value) =>
    present.has(value) ? [] : [{ value, label: getLabel(value), count: 0 }],
  );
  return [...buckets, ...missing];
};

export const initialSearchFilters = (
  initialWorkspaceId: string | undefined,
): SearchFilters => ({
  editedByUserIds: [],
  kinds: [],
  mimeTypes: [],
  types: [],
  workspaceIds: initialWorkspaceId ? [initialWorkspaceId] : [],
});

export type SearchFacetParams = {
  enabled: boolean;
  organizationId: string;
  userId: string;
  query: string;
  workspaceIds: string[];
  types: GlobalSearchResultType[];
  kinds: EntityKind[];
  editedByUserIds: string[];
  mimeTypes: string[];
  updatedFrom?: string | undefined;
  updatedTo?: string | undefined;
};
