import { panic } from "better-result";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";

import {
  createStatuteSlug,
  STATUTE_SLUG_MAX_LENGTH,
} from "@stll/api-contract/statute-route";
import { compareCodeUnit } from "@stll/collation";
import { sha256Hex } from "@stll/sha256/bun";

import { anyOf } from "@/api/db/predicates";
import { legislationDocuments } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateAdvisoryBatch } from "@/api/lib/db/aggregate-lock";
import { versionSortKey } from "@/api/lib/legal-search/legislation-validity-window";
import { logger } from "@/api/lib/observability/logger";

type Work = {
  sourceId: SafeId<"legislationSource">;
  eli: string;
  language: string;
};
type AddressRequest = Work & {
  country: string;
  title: string;
  existingAddress: { country: string; slug: string } | null;
};
const workKey = (work: Work) =>
  JSON.stringify([work.sourceId, work.eli, work.language]);
// Locks and digests retain the three-column Work identity; address assignment
// and inheritance also distinguish the requested country.
const allocationKey = (work: Work & { country: string }) =>
  JSON.stringify([work.sourceId, work.eli, work.language, work.country]);
const workWhere = (work: Work & { country: string }) =>
  and(
    eq(legislationDocuments.sourceId, work.sourceId),
    eq(legislationDocuments.eli, work.eli),
    eq(legislationDocuments.language, work.language),
    eq(legislationDocuments.country, work.country),
  );

type AddressOutcome =
  | "retained"
  | "retained-legacy-shared"
  | "inherited-legacy-shared"
  | "inherited"
  | "minted"
  | "discriminated"
  | "unavailable";
type AddressAssignment = { slug: string | null; outcome: AddressOutcome };

// This final suffix belongs exclusively to identity-derived allocations.
// createStatuteSlug remains a raw candidate projection. This allocation owner
// never persists a reserved ordinary candidate: a literal title producing it
// must receive its own identity suffix too.
const RESERVED_ADDRESS = /-work-[a-f0-9]{64}$/u;
const discriminatedSlug = (base: string, work: Work) => {
  const suffix = `-work-${sha256Hex(workKey(work))}`;
  let stem = base.slice(0, STATUTE_SLUG_MAX_LENGTH - suffix.length);
  while (stem.endsWith("-")) {
    stem = stem.slice(0, -1);
  }
  return `${stem}${suffix}`;
};

type AddressPlan = AddressRequest & {
  base: string | null;
  established: boolean;
};
const reportAddressChoices = (
  plans: readonly AddressPlan[],
  chosen: readonly AddressAssignment[],
) => {
  const discriminated = chosen.filter(
    (item) => item.outcome === "discriminated",
  ).length;
  const legacyShared = chosen.filter(
    (item) =>
      item.outcome === "retained-legacy-shared" ||
      item.outcome === "inherited-legacy-shared",
  ).length;
  if (discriminated > 0 || legacyShared > 0) {
    const choices = chosen.flatMap((assignment, index) => {
      switch (assignment.outcome) {
        case "discriminated":
        case "retained-legacy-shared":
        case "inherited-legacy-shared": {
          const plan = plans[index];
          if (plan === undefined || assignment.slug === null) {
            return panic("Legislation address choice identity is missing");
          }
          return [
            {
              type: assignment.outcome,
              work: {
                sourceId: plan.sourceId,
                eli: plan.eli,
                language: plan.language,
              },
              candidateAddress: { country: plan.country, slug: plan.base },
              address: { country: plan.country, slug: assignment.slug },
            },
          ];
        }
        case "retained":
        case "inherited":
        case "minted":
        case "unavailable":
          return [];
        default:
          assignment.outcome satisfies never;
          return panic("Unknown legislation address outcome");
      }
    });
    logger.info("legislation.addresses.chosen", {
      discriminated,
      legacyShared,
      choices,
    });
  }
};

/** The caller writes these assignments in this transaction, before locks end.
 * Batch Work locks precede every address lock, including backfill pages. */
export const resolveLegislationAddressesTx = async (
  tx: Transaction,
  requests: readonly AddressRequest[],
): Promise<AddressAssignment[]> => {
  // Ingest supplies one title; an unaddressed backfill Work may have several
  // historical titles in one page. Pick the same candidate in either row order.
  const workRequests = new Map<string, AddressRequest>();
  for (const request of requests) {
    const key = allocationKey(request);
    const prior = workRequests.get(key);
    if (
      prior === undefined ||
      compareCodeUnit(request.title, prior.title) < 0
    ) {
      workRequests.set(key, request);
    }
  }
  const works = [...workRequests.values()].toSorted((a, b) =>
    compareCodeUnit(allocationKey(a), allocationKey(b)),
  );
  if (works.length === 0) {
    return [];
  }
  await withAggregateAdvisoryBatch({
    aggregate: "legislationAmendmentWork",
    ids: works,
    tx,
  });
  const storedRows = await tx
    .selectDistinctOn(
      [
        legislationDocuments.sourceId,
        legislationDocuments.eli,
        legislationDocuments.language,
        legislationDocuments.country,
      ],
      {
        sourceId: legislationDocuments.sourceId,
        eli: legislationDocuments.eli,
        language: legislationDocuments.language,
        country: legislationDocuments.country,
        slug: legislationDocuments.slug,
      },
    )
    .from(legislationDocuments)
    .where(
      and(anyOf(works.map(workWhere)), isNotNull(legislationDocuments.slug)),
    )
    .orderBy(
      legislationDocuments.sourceId,
      legislationDocuments.eli,
      legislationDocuments.language,
      legislationDocuments.country,
      desc(sql`${legislationDocuments.windowDisposition} <> 'withdrawn'`),
      desc(versionSortKey(legislationDocuments.versionValidFrom)),
      desc(legislationDocuments.id),
    )
    .limit(works.length);
  const storedAddresses = new Map(
    storedRows.map((row) => [allocationKey(row), row]),
  );
  const inherited = new Map(
    works.map((work) => {
      const stored = storedAddresses.get(allocationKey(work));
      return [
        allocationKey(work),
        {
          slug:
            stored?.slug ??
            createStatuteSlug({ eli: work.eli, title: work.title }),
          stored: stored !== undefined,
        },
      ] as const;
    }),
  );
  const plans: AddressPlan[] = requests.map((request) => {
    const owner = inherited.get(allocationKey(request));
    if (owner === undefined) {
      return panic("Legislation address Work was not locked");
    }
    const existingAddress =
      request.existingAddress?.country === request.country
        ? request.existingAddress
        : null;
    return {
      ...request,
      existingAddress,
      base: existingAddress?.slug ?? owner.slug,
      established: existingAddress !== null || owner.stored,
    };
  });
  const addressKey = (address: { country: string; slug: string }) =>
    JSON.stringify([address.country, address.slug]);
  const bases = plans.flatMap((plan) =>
    plan.base === null ? [] : [{ country: plan.country, slug: plan.base }],
  );
  const distinct = [
    ...new Map(bases.map((base) => [addressKey(base), base])).values(),
  ];
  await withAggregateAdvisoryBatch({
    aggregate: "legislationAddress",
    ids: distinct,
    tx,
  });
  // Equality predicates use the existing country+slug index. Derived suffixes
  // never belong to ordinary allocations, so no family search or retry is
  // needed; a retained Work continues to own all its established aliases.
  const storedOwners =
    distinct.length === 0
      ? []
      : await tx
          .select({
            sourceId: legislationDocuments.sourceId,
            eli: legislationDocuments.eli,
            language: legislationDocuments.language,
            country: legislationDocuments.country,
            slug: legislationDocuments.slug,
          })
          .from(legislationDocuments)
          .where(
            anyOf(
              distinct.map((address) =>
                and(
                  eq(legislationDocuments.country, address.country),
                  eq(legislationDocuments.slug, address.slug),
                ),
              ),
            ),
          );
  const owners = new Map<string, Set<string>>();
  const claim = (country: string, slug: string, work: Work) => {
    const key = addressKey({ country, slug });
    const prior = owners.get(key) ?? new Set<string>();
    prior.add(workKey(work));
    owners.set(key, prior);
  };
  for (const owner of storedOwners) {
    if (owner.slug !== null) {
      claim(owner.country, owner.slug, owner);
    }
  }
  for (const plan of plans) {
    if (plan.established && plan.base !== null) {
      claim(plan.country, plan.base, plan);
    }
  }
  const newAssignments = new Map<string, AddressAssignment>();
  for (const plan of plans.toSorted((a, b) =>
    compareCodeUnit(allocationKey(a), allocationKey(b)),
  )) {
    if (
      plan.established ||
      plan.base === null ||
      newAssignments.has(allocationKey(plan))
    ) {
      continue;
    }
    const key = addressKey({ country: plan.country, slug: plan.base });
    const occupied = (owners.get(key)?.size ?? 0) > 0;
    const discriminate = occupied || RESERVED_ADDRESS.test(plan.base);
    const slug = discriminate ? discriminatedSlug(plan.base, plan) : plan.base;
    newAssignments.set(allocationKey(plan), {
      slug,
      outcome: discriminate ? "discriminated" : "minted",
    });
    claim(plan.country, slug, plan);
  }
  const chosen = plans.map((plan): AddressAssignment => {
    if (plan.base === null) {
      return { slug: null, outcome: "unavailable" };
    }
    if (!plan.established) {
      return (
        newAssignments.get(allocationKey(plan)) ??
        panic("Legislation address assignment is missing")
      );
    }
    const shared = [
      ...(owners.get(addressKey({ country: plan.country, slug: plan.base })) ??
        []),
    ].some((key) => key !== workKey(plan));
    if (plan.existingAddress !== null) {
      return {
        slug: plan.base,
        outcome: shared ? "retained-legacy-shared" : "retained",
      };
    }
    return {
      slug: plan.base,
      outcome: shared ? "inherited-legacy-shared" : "inherited",
    };
  });
  reportAddressChoices(plans, chosen);
  return chosen;
};
