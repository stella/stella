import { Result } from "better-result";

import type { StoredRawResultReader } from "@stll/case-law-ingestion-core/ingestion-types";

import type { SafeId } from "@/api/lib/branded-types";
import {
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";
import { readStoredRawFromS3 } from "@/api/lib/legal-search/stored-raw";

type ReadLegislationOriginalOptions = {
  sourceId: SafeId<"legislationSource">;
  key: string;
  read?: StoredRawResultReader | undefined;
};

/**
 * Only this source's content-addressed, complete originals can prove wording.
 *
 * Ingestion alone reads them; kept apart from the version reads so public
 * routes do not load the raw payload storage.
 */
export const readLegislationOriginal = async ({
  sourceId,
  key,
  // oxlint-disable-next-line checked-stored-payload-read/checked-stored-payload-read -- Compared below with the whole key this source writes, which also refuses another source's object.
  read = readStoredRawFromS3,
}: ReadLegislationOriginalOptions) => {
  const owner = { family: RAW_SOURCE_FAMILY.LEGISLATION, sourceId } as const;
  const prefix = `${owner.family}/raw/${sourceId}/`;
  if (
    !key.startsWith(prefix) ||
    !/^[0-9a-f]{64}$/u.test(key.slice(prefix.length))
  ) {
    return { type: "unproven" } as const;
  }
  const original = await read(key);
  if (original.isErr()) {
    return { type: "read-failed", error: original.error } as const;
  }
  if (
    original.value === null ||
    rawSourcePayloadKey({ owner, data: original.value }) !== key
  ) {
    return { type: "unproven" } as const;
  }
  const bytes = original.value;
  const decoded = Result.try(() =>
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
  );
  return decoded.isOk()
    ? ({ type: "original", data: decoded.value } as const)
    : ({ type: "unproven" } as const);
};
