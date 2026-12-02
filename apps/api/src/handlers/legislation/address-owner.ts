import { panic, Result, TaggedError } from "better-result";
import { and, desc, eq, isNotNull, not, sql } from "drizzle-orm";

import {
  createStatuteSlug,
  STATUTE_SLUG_MAX_LENGTH,
} from "@stll/api-contract/statute-route";
import { compareCodeUnit } from "@stll/collation";
import { sha256Hex } from "@stll/sha256/bun";

import { legislationDocuments } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateLock,
  withAggregateSavepoint,
} from "@/api/lib/db/aggregate-lock";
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

class LegislationAddressReplan extends TaggedError("LegislationAddressReplan")<{
  message: string;
  nextAttempts: readonly (readonly [string, number])[];
}> {}

type AddressOutcome =
  | "retained"
  | "retained-legacy-shared"
  | "inherited-legacy-shared"
  | "inherited"
  | "minted"
  | "discriminated"
  | "unavailable";
type AddressAssignment = { slug: string | null; outcome: AddressOutcome };

const discriminatedSlug = (base: string, work: Work, attempt: number) => {
  const suffix = `-work-${sha256Hex(workKey(work))}${attempt === 1 ? "" : `-${attempt}`}`;
  return `${base.slice(0, STATUTE_SLUG_MAX_LENGTH - suffix.length).replace(/-+$/u, "")}${suffix}`;
};

/** The caller writes these assignments in this transaction, before locks end.
 * Batch Work locks precede every address lock, including backfill pages. */
export const resolveLegislationAddressesTx = async (
  tx: Transaction,
  requests: readonly AddressRequest[],
): Promise<AddressAssignment[]> => {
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
  const inherited = new Map<string, { slug: string | null; stored: boolean }>();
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
    inherited.set(workKey(work), {
      slug:
        stored?.slug ?? createStatuteSlug({ eli: work.eli, title: work.title }),
      stored: stored !== undefined,
    });
  }
  let attempts = new Map<string, number>();
  for (;;) {
    const planAttempts = attempts;
    const assignments = requests.map((request) => {
      const owner = inherited.get(workKey(request));
      if (owner === undefined) {
        return panic("Legislation address Work was not locked");
      }
      const attempt = planAttempts.get(workKey(request)) ?? 0;
      const slug =
        request.existingSlug ??
        (owner.slug === null || attempt === 0
          ? owner.slug
          : discriminatedSlug(owner.slug, request, attempt));
      let outcome: AddressOutcome;
      if (request.existingSlug !== null) {
        outcome = "retained";
      } else if (slug === null) {
        outcome = "unavailable";
      } else if (attempt > 0) {
        outcome = "discriminated";
      } else {
        outcome = owner.stored ? "inherited" : "minted";
      }
      return {
        ...request,
        slug,
        outcome,
        storedWorkAddress: owner.stored && attempt === 0,
      };
    });
    const addresses = assignments.flatMap((assignment) =>
      assignment.slug === null
        ? []
        : [{ ...assignment, slug: assignment.slug, original: assignment }],
    );
    const addressKey = (address: { country: string; slug: string }) =>
      JSON.stringify([address.country, address.slug]);
    const distinct = [
      ...new Map(
        addresses.map((address) => [addressKey(address), address]),
      ).values(),
    ].toSorted(
      (a, b) =>
        compareCodeUnit(a.country, b.country) ||
        compareCodeUnit(a.slug, b.slug),
    );
    const planned = await Result.tryPromise({
      try: async () =>
        await withAggregateSavepoint(tx, async (savepoint) => {
          for (const address of distinct) {
            await withAggregateLock({
              aggregate: "legislationAddress",
              id: address,
              tx: savepoint,
            });
          }
          const claimed = new Map<string, string>();
          const sharedEstablished = new Set<(typeof assignments)[number]>();
          const nextAttempts = new Map(planAttempts);
          let replan = false;
          for (const address of addresses.toSorted((a, b) =>
            compareCodeUnit(workKey(a), workKey(b)),
          )) {
            const key = workKey(address);
            const [storedOther] = await savepoint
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
            const retainedOther = addresses.some(
              (other) =>
                (other.existingSlug !== null || other.storedWorkAddress) &&
                addressKey(other) === addressKey(address) &&
                workKey(other) !== key,
            );
            const claimedBy = claimed.get(addressKey(address));
            const shared =
              storedOther !== undefined ||
              retainedOther ||
              (claimedBy !== undefined && claimedBy !== key);
            if (address.existingSlug !== null || address.storedWorkAddress) {
              // Persisted aliases and inherited Work ownership stay byte-exact.
              // Another expression adds no new cross-Work address owner.
              if (shared) {
                sharedEstablished.add(address.original);
              }
            } else if (shared) {
              nextAttempts.set(key, (planAttempts.get(key) ?? 0) + 1);
              replan = true;
            } else {
              claimed.set(addressKey(address), key);
            }
          }
          if (replan) {
            // Roll back only planning locks, then acquire the complete next
            // candidate set in order. Never acquire a lower address key late.
            throw new LegislationAddressReplan({
              message: "Plan the next stable legislation address",
              nextAttempts: [...nextAttempts],
            });
          }
          return assignments.map((assignment) => {
            if (!sharedEstablished.has(assignment)) {
              return { slug: assignment.slug, outcome: assignment.outcome };
            }
            return {
              slug: assignment.slug,
              outcome:
                assignment.existingSlug === null
                  ? ("inherited-legacy-shared" as const)
                  : ("retained-legacy-shared" as const),
            };
          });
        }),
      catch: (cause: unknown) => cause,
    });
    if (Result.isError(planned)) {
      if (!(planned.error instanceof LegislationAddressReplan)) {
        throw planned.error;
      }
      attempts = new Map(planned.error.nextAttempts);
      continue;
    }
    const chosen = planned.value;
    const discriminated = chosen.filter(
      (item) => item.outcome === "discriminated",
    ).length;
    const legacyShared = chosen.filter(
      (item) =>
        item.outcome === "retained-legacy-shared" ||
        item.outcome === "inherited-legacy-shared",
    ).length;
    if (discriminated > 0 || legacyShared > 0) {
      logger.info("legislation.addresses.chosen", {
        discriminated,
        legacyShared,
      });
    }
    return chosen;
  }
};
