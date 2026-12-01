import { panic, TaggedError } from "better-result";
import { and, desc, eq, isNotNull, not, sql } from "drizzle-orm";

import { createStatuteSlug } from "@stll/api-contract/statute-route";
import { compareCodeUnit } from "@stll/collation";
import { declareFingerprintFields } from "@stll/errors";

import { legislationDocuments } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { versionSortKey } from "@/api/lib/legal-search/legislation-validity-window";

type Work = {
  sourceId: SafeId<"legislationSource">;
  eli: string;
  language: string;
};
type AddressRequest = Work & {
  country: string;
  title: string;
  existingSlug: string | null;
};
const workKey = (work: Work) =>
  JSON.stringify([work.sourceId, work.eli, work.language]);
const workWhere = (work: Work) =>
  and(
    eq(legislationDocuments.sourceId, work.sourceId),
    eq(legislationDocuments.eli, work.eli),
    eq(legislationDocuments.language, work.language),
  );

export class LegislationAddressCollision extends TaggedError(
  "LegislationAddressCollision",
)<{
  message: string;
  country: string;
  slug: string;
  reason: "owned-by-another-work";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

/** The caller writes these assignments in this transaction, before locks end.
 * Batch Work locks precede every address lock, including backfill pages. */
export const resolveLegislationAddressesTx = async (
  tx: Transaction,
  requests: readonly AddressRequest[],
): Promise<(string | null)[]> => {
  const works = [
    ...new Map(requests.map((request) => [workKey(request), request])).values(),
  ].toSorted(
    (a, b) =>
      compareCodeUnit(a.sourceId, b.sourceId) ||
      compareCodeUnit(a.eli, b.eli) ||
      compareCodeUnit(a.language, b.language),
  );
  for (const work of works) {
    await withAggregateLock({
      aggregate: "legislationAmendmentWork",
      id: work,
      tx,
    });
  }
  const inherited = new Map<string, string | null>();
  for (const work of works) {
    const [stored] = await tx
      .select({ slug: legislationDocuments.slug })
      .from(legislationDocuments)
      .where(and(workWhere(work), isNotNull(legislationDocuments.slug)))
      // Match the sitemap's newest listed-expression owner; withdrawn-only
      // Works still retain their addresses for later publisher observations.
      .orderBy(
        desc(sql`${legislationDocuments.windowDisposition} <> 'withdrawn'`),
        desc(versionSortKey(legislationDocuments.versionValidFrom)),
        desc(legislationDocuments.id),
      )
      .limit(1);
    inherited.set(
      workKey(work),
      stored?.slug ?? createStatuteSlug({ eli: work.eli, title: work.title }),
    );
  }
  const assignments = requests.map((request) => {
    const inheritedSlug = inherited.get(workKey(request));
    if (inheritedSlug === undefined) {
      return panic("Legislation address Work was not locked");
    }
    return { ...request, slug: request.existingSlug ?? inheritedSlug };
  });
  const addresses = assignments.flatMap((request) =>
    request.slug === null ? [] : [{ ...request, slug: request.slug }],
  );
  const distinct = [
    ...new Map(
      addresses.map((address) => [
        JSON.stringify([address.country, address.slug]),
        address,
      ]),
    ).values(),
  ].toSorted(
    (a, b) =>
      compareCodeUnit(a.country, b.country) || compareCodeUnit(a.slug, b.slug),
  );
  for (const address of distinct) {
    await withAggregateLock({
      aggregate: "legislationAddress",
      id: address,
      tx,
    });
  }
  for (const address of distinct) {
    const requestedCollision = addresses.some(
      (other) =>
        other.country === address.country &&
        other.slug === address.slug &&
        workKey(other) !== workKey(address),
    );
    const [storedCollision] = await tx
      .select({ id: legislationDocuments.id })
      .from(legislationDocuments)
      .where(
        and(
          eq(legislationDocuments.country, address.country),
          eq(legislationDocuments.slug, address.slug),
          not(workWhere(address)),
        ),
      )
      .limit(1);
    if (requestedCollision || storedCollision !== undefined) {
      throw new LegislationAddressCollision({
        message: "Legislation address belongs to another Work",
        country: address.country,
        slug: address.slug,
        reason: "owned-by-another-work",
      });
    }
  }
  return assignments.map(({ slug }) => slug);
};
