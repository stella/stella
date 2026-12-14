/**
 * The countries an operator gives up with one flip: those the generation
 * being replaced answers for and the one taking over holds no copy of.
 *
 * Only a generation that routes any country can give one up. One that
 * declares its routes is proven on each of them, whatever is asked. A country
 * is accepted as given up only when:
 *
 * - the target's own states name its index, so the name says something: a
 *   country nothing is owed for is a mistyped one;
 * - no state of the target names an applied copy there. A country it holds
 *   is proven, never given up.
 *
 * What follows from it is narrow: the country's index of the target needs no
 * proof (it has nothing to prove), and the parity decision accepts the loss
 * of the copies the replaced generation shows in its own index of that
 * country, and of no other copy (`corpus-index-flip-parity.ts`). The route
 * must still be seeded, so the target keeps taking the country's changes.
 *
 * Read in the transaction that decides: a copy applied since makes the flip
 * refuse there. That the country's index is missing or empty in the engine
 * too is checked before it (`corpus-index-generation-flip.ts`).
 */
import { Result, TaggedError } from "better-result";

import { declareFingerprintFields } from "@stll/errors";

import type { Transaction } from "@/api/db/types";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  corpusIndexIdFromManifest,
  corpusIndexManifestCoversJurisdiction,
  corpusIndexRouteSetIsOpen,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  countCorpusIndexNamedCopiesTx,
  readCorpusIndexNamedRoutesTx,
} from "@/api/lib/legal-search/corpus-index-named-routes";

const GIVEN_UP = Symbol("corpus-index-flip-given-up");

/** One country given up; only `readCorpusIndexFlipGivenUpTx` makes one. */
export type CorpusIndexFlipGivenUp = {
  readonly [GIVEN_UP]: true;
  country: string;
  /** The target's index of the country, which holds no copy a state names. */
  candidateIndexId: string;
  /** The replaced generation's index of it; null when it routes none. */
  servingIndexId: string | null;
  /** Statutes the replaced generation's states name a copy of there. */
  lostCopies: number;
};

export class CorpusIndexFlipGiveUpRefusedError extends TaggedError(
  "CorpusIndexFlipGiveUpRefusedError",
)<{
  message: string;
  reason: "closed_route_set" | "country_not_named" | "country_held";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export const readCorpusIndexFlipGivenUpTx = async (
  tx: Transaction,
  {
    family,
    serving,
    candidate,
    countries,
  }: {
    family: CorpusFamily;
    /** The generation being replaced; null when none serves. */
    serving: string | null;
    candidate: string;
    countries: readonly string[];
  },
): Promise<
  Result<CorpusIndexFlipGivenUp[], CorpusIndexFlipGiveUpRefusedError>
> => {
  if (countries.length === 0) {
    return Result.ok([]);
  }
  const manifest = requireCorpusIndexManifest(family, candidate);
  if (!corpusIndexRouteSetIsOpen(manifest)) {
    return Result.err(
      new CorpusIndexFlipGiveUpRefusedError({
        message: `${family}/${candidate} declares its routes and needs each of them proven; no country can be given up`,
        reason: "closed_route_set",
      }),
    );
  }
  const target = { family, generation: candidate };
  const named = new Set(await readCorpusIndexNamedRoutesTx(tx, target));
  const servingManifest =
    serving === null ? null : requireCorpusIndexManifest(family, serving);
  const routes = countries.map((country) => ({
    country,
    candidateIndexId: corpusIndexIdFromManifest(manifest, country),
    servingIndexId:
      servingManifest !== null &&
      corpusIndexManifestCoversJurisdiction(servingManifest, country)
        ? corpusIndexIdFromManifest(servingManifest, country)
        : null,
  }));
  const unnamed = routes.find(
    ({ candidateIndexId }) => !named.has(candidateIndexId),
  );
  if (unnamed !== undefined) {
    return Result.err(
      new CorpusIndexFlipGiveUpRefusedError({
        message: `No state of ${family}/${candidate} names ${unnamed.candidateIndexId}, so giving up ${unnamed.country} gives up nothing; leave it out`,
        reason: "country_not_named",
      }),
    );
  }
  const heldCopies = await countCorpusIndexNamedCopiesTx(tx, {
    ...target,
    indexIds: routes.map(({ candidateIndexId }) => candidateIndexId),
  });
  for (const { country, candidateIndexId } of routes) {
    const held = heldCopies.get(candidateIndexId) ?? 0;
    if (held > 0) {
      return Result.err(
        new CorpusIndexFlipGiveUpRefusedError({
          message: `${family}/${candidate} holds ${String(held)} copies in ${candidateIndexId}, so ${country} is not its to give up; prove the route instead`,
          reason: "country_held",
        }),
      );
    }
  }
  const shownCopies =
    serving === null
      ? new Map<string, number>()
      : await countCorpusIndexNamedCopiesTx(tx, {
          family,
          generation: serving,
          indexIds: routes.flatMap(({ servingIndexId }) =>
            servingIndexId === null ? [] : [servingIndexId],
          ),
        });
  return Result.ok(
    routes.map((route) => ({
      [GIVEN_UP]: true,
      ...route,
      lostCopies:
        route.servingIndexId === null
          ? 0
          : (shownCopies.get(route.servingIndexId) ?? 0),
    })),
  );
};
