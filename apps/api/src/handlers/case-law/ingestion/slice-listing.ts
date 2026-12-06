// parser-output-unchanged: Enforce a reconciliation page declaration in the shared proof reader without changing record parsing.
/**
 * List one slice with main's persisted reconciliation keys. Court evidence is
 * retained separately before those keys deduplicate the publisher's entries;
 * the census derives its distinct court-qualified observations from it.
 */

import { Err, Ok, Result } from "better-result";

import type {
  CensusListingIdentity,
  ReconciliationListingItem,
  ReconciliationSlicePage,
  SourceReconciliation,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { listingIdentityKey } from "@stll/case-law-ingestion-core/ingestion-types";

import { abortableSleep } from "@/api/handlers/case-law/ingestion/abortable-sleep";
import {
  censusListingEvidenceKey,
  censusListingIdentity,
} from "@/api/lib/case-law/census-listing-identity";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";

/**
 * Pages requested for one slice before the listing gives up on it.
 *
 * `totalPages` is the publisher's number and the response validators only
 * require it to be a number at all. Without a ceiling one wrong value turns a
 * single slice into an unbounded request sequence against that publisher.
 * Far above any real slice, so reaching it means the listing is not walkable
 * rather than merely large.
 */
export const MAX_SLICE_PAGES = 200;

export type ListedSlice = {
  /** Distinct keyable identities, first listing of each. */
  keyed: Map<string, ReconciliationListingItem>;
  /** Full census evidence before the coarser reconciliation keys deduplicate items. */
  censusIdentities: CensusListingIdentity[];
  /** Items the publisher listed, including repeats and unkeyable ones. */
  listed: number;
  unidentifiable: number;
  duplicate: number;
  /** Absent when the listing exposes only enumeration, rather than a count. */
  publisherCount?: number | undefined;
  /** Page requests the listing made, the first included. */
  pages: number;
  /** The adapter returned a placeholder rather than a verified empty listing. */
  standIn?: true;
};

/**
 * How many passes over a slice each proof makes, for a caller that has to
 * bound a listing's worst case.
 */
export const SLICE_LISTING_PASSES = {
  count: 1,
  identities: 2,
} as const;

/**
 * What a caller needs a listing to prove. `identities` certifies the exact
 * set a slice holds, which is what recording its coverage complete rests on
 * (case-law AGENTS.md rule 19). `count` only sums it: a record replaced
 * between pages leaves the count unchanged, so a second pass would cost the
 * publisher a full listing and change nothing a count can say.
 */
export const SLICE_LISTING_PROOF = {
  COUNT: "count",
  IDENTITIES: "identities",
} as const;

type SliceListingProof =
  (typeof SLICE_LISTING_PROOF)[keyof typeof SLICE_LISTING_PROOF];

export type SliceListingPass = "listing" | "verification";

/** Durable pages are private to the work unit and cannot establish coverage on their own. */
export type SliceListingCheckpoint = {
  readPage: (
    pass: SliceListingPass,
    page: number,
  ) => Promise<SlicePage | undefined>;
  savePage: (input: {
    pass: SliceListingPass;
    page: number;
    response: SlicePage;
  }) => Promise<Result<void, AdapterFetchError>>;
  beforePage: () => Result<void, AdapterFetchError>;
};

type ListReconciliationSliceOptions = {
  adapterKey: string;
  proof: SliceListingProof;
  /** Use the more recent payload once both passes have proved the same identities. */
  useVerifiedPayload?: boolean | undefined;
  listSlicePage: (
    ...args: Parameters<SourceReconciliation["listSlicePage"]>
  ) => Promise<SlicePage | Result<SlicePage, AdapterFetchError>>;
  slice: string;
  /** Pause before every page after the first. */
  pageDelayMs: number;
  /** One page request, wire time and any publisher-gate queueing together. */
  pageTimeoutMs: number;
  /** An adapter's declared per-pass bound, when below the general cap. */
  pageLimit?: number | undefined;
  sleep: (ms: number) => Promise<void>;
  signal?: AbortSignal | undefined;
  checkpoint?: SliceListingCheckpoint | undefined;
};

type SlicePage = ReconciliationSlicePage;

const validateListedPage = ({
  adapterKey,
  slice,
  listed,
  pageLimit,
  totalPages,
  publisherCount,
  isCheckpointed,
}: Pick<
  ListReconciliationSliceOptions,
  "adapterKey" | "slice" | "pageLimit"
> & {
  listed: SlicePage;
  totalPages: number | undefined;
  publisherCount: number | undefined;
  isCheckpointed: boolean;
}): Result<void, AdapterFetchError> => {
  if (
    isCheckpointed &&
    (!Number.isSafeInteger(listed.totalPages) ||
      listed.totalPages < 0 ||
      (totalPages !== undefined && totalPages !== listed.totalPages) ||
      (listed.totalPages === 0 && listed.items.length > 0))
  ) {
    return Result.err(
      new AdapterFetchError({
        message: "Slice listing stated an invalid or changing page total",
        adapterKey,
        cursor: slice,
      }),
    );
  }
  if (pageLimit !== undefined && listed.totalPages > pageLimit) {
    return Result.err(
      new AdapterFetchError({
        message: `Whole-source listing exceeded its ${pageLimit}-page declaration`,
        adapterKey,
        cursor: slice,
      }),
    );
  }
  if (
    listed.publisherCount !== undefined &&
    (!Number.isSafeInteger(listed.publisherCount) ||
      listed.publisherCount < 0 ||
      (publisherCount !== undefined &&
        publisherCount !== listed.publisherCount))
  ) {
    return Result.err(
      new AdapterFetchError({
        message: "Slice listing stated an invalid or changing publisher count",
        adapterKey,
        cursor: slice,
      }),
    );
  }
  return Result.ok(undefined);
};

/** One pass over every page of a slice, keyed as the ingest keys it. */
const listSlicePass = async (
  pass: SliceListingPass,
  {
    adapterKey,
    listSlicePage,
    pageDelayMs,
    pageLimit,
    pageTimeoutMs,
    slice,
    sleep,
    signal,
    checkpoint,
  }: ListReconciliationSliceOptions,
): Promise<Result<ListedSlice, AdapterFetchError>> => {
  const listing: ListedSlice = {
    keyed: new Map(),
    censusIdentities: [],
    listed: 0,
    unidentifiable: 0,
    duplicate: 0,
    pages: 0,
  };
  let totalPages: number | undefined;
  for (let page = 0; ; page += 1) {
    signal?.throwIfAborted();
    const saved = await checkpoint?.readPage(pass, page);
    if (saved === undefined && page > 0) {
      await abortableSleep(sleep, pageDelayMs, signal);
      signal?.throwIfAborted();
    }
    if (saved === undefined) {
      const admitted = checkpoint?.beforePage();
      if (admitted?.isErr()) {
        return Result.err(admitted.error);
      }
    }
    const response =
      saved ??
      (await listSlicePage({
        slice,
        page,
        signal:
          signal === undefined
            ? AbortSignal.timeout(pageTimeoutMs)
            : AbortSignal.any([signal, AbortSignal.timeout(pageTimeoutMs)]),
      }));
    if (response instanceof Err) {
      return Result.err(response.error);
    }
    const listed = response instanceof Ok ? response.value : response;
    const valid = validateListedPage({
      adapterKey,
      slice,
      listed,
      pageLimit,
      totalPages,
      publisherCount: listing.publisherCount,
      isCheckpointed: checkpoint !== undefined,
    });
    if (valid.isErr()) {
      return Result.err(valid.error);
    }
    totalPages = listed.totalPages;
    if (listed.publisherCount !== undefined) {
      listing.publisherCount = listed.publisherCount;
    }
    if (saved === undefined) {
      const staged = await checkpoint?.savePage({
        pass,
        page,
        response: listed,
      });
      if (staged?.isErr()) {
        return Result.err(staged.error);
      }
    }
    listing.pages += 1;
    listing.listed += listed.items.length;
    for (const item of listed.items) {
      listing.censusIdentities.push(censusListingIdentity(item));
      const identityKey = listingIdentityKey(item.identity);
      if (identityKey === null) {
        listing.unidentifiable += 1;
        continue;
      }
      if (listing.keyed.has(identityKey)) {
        // A publisher lists a document once per docket it settles; the same
        // identity twice is one document.
        listing.duplicate += 1;
        continue;
      }
      listing.keyed.set(identityKey, item);
    }
    if (page + 1 >= listed.totalPages) {
      if (listed.totalPages === 0 && listing.publisherCount !== 0) {
        listing.standIn = true;
      }
      return Result.ok(listing);
    }
    if (page + 1 >= MAX_SLICE_PAGES) {
      return Result.err(
        new AdapterFetchError({
          message: `Slice listing exceeded ${MAX_SLICE_PAGES} pages`,
          adapterKey,
          cursor: slice,
        }),
      );
    }
  }
};

const sameCensusEvidence = (
  first: readonly CensusListingIdentity[],
  second: readonly CensusListingIdentity[],
): boolean => {
  if (first.length !== second.length) {
    return false;
  }
  const counts = new Map<string | null, number>();
  for (const entry of first) {
    const key = censusListingEvidenceKey(entry);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const entry of second) {
    const key = censusListingEvidenceKey(entry);
    const remaining = counts.get(key) ?? 0;
    if (remaining === 0) {
      return false;
    }
    counts.set(key, remaining - 1);
  }
  return true;
};

const sameIdentities = (first: ListedSlice, second: ListedSlice): boolean =>
  first.publisherCount === second.publisherCount &&
  first.standIn === second.standIn &&
  first.unidentifiable === second.unidentifiable &&
  sameCensusEvidence(first.censusIdentities, second.censusIdentities) &&
  first.keyed.size === second.keyed.size &&
  [...first.keyed.keys()].every((identityKey) => second.keyed.has(identityKey));

/**
 * Every page of one slice, or an error. Never a partial listing: an
 * undercount would be recorded as if it were the whole slice, and an
 * undercounted slice can read as fully collected. A page request that rejects
 * rejects this call with the adapter's own error, so a caller that classifies
 * adapter failures still sees them unchanged.
 *
 * Under the `identities` proof a non-empty slice is listed twice and accepted
 * only when both passes name the same identities (case-law AGENTS.md rule
 * 19). One pass cannot see a record the publisher inserted at an offset it
 * had already read: the reported count and the distinct identities still
 * agree, and the slice would read as fully collected while that record was
 * never listed. A changed slice is refused like any failed listing, so its
 * previous ledger row stands and a later walk lists it again. A slice that
 * answered empty in one request costs that request: there is nothing a second
 * pass could find that the first replaced. One read empty across several
 * requests is verified like any other, since a record can land on a page the
 * walk has already passed.
 */
export const listReconciliationSlice = async (
  options: ListReconciliationSliceOptions,
): Promise<Result<ListedSlice, AdapterFetchError>> => {
  const first = await listSlicePass("listing", options);
  if (
    Result.isError(first) ||
    (first.value.listed === 0 && first.value.pages === 1) ||
    options.proof === SLICE_LISTING_PROOF.COUNT
  ) {
    return first;
  }
  const { adapterKey, pageDelayMs, slice, sleep, signal } = options;
  await abortableSleep(sleep, pageDelayMs, signal);
  const verification = await listSlicePass("verification", options);
  if (Result.isError(verification)) {
    return verification;
  }
  if (sameIdentities(first.value, verification.value)) {
    return options.useVerifiedPayload === true ? verification : first;
  }
  return Result.err(
    new AdapterFetchError({
      message: `Slice ${slice} changed while it was listed: ${String(first.value.keyed.size)} identities, then ${String(verification.value.keyed.size)}`,
      adapterKey,
      cursor: slice,
    }),
  );
};
