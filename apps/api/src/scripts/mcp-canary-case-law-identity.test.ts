import { describe, expect, test } from "bun:test";

import {
  type CallCaseLawTool,
  sampleCaseLawIdentities,
} from "./mcp-canary-case-law-identity";

const SUPREME = "Nejvyšší soud";
const CONSTITUTIONAL = "Ústavní soud";

const hits = {
  [SUPREME]: {
    caseNumber: "26 Cdo 109/2023",
    court: SUPREME,
    decisionId: "supreme",
    ecli: "ECLI:CZ:NS:2023:26.CDO.109.2023.1",
  },
  [CONSTITUTIONAL]: {
    caseNumber: "Pl.ÚS 32/25",
    court: CONSTITUTIONAL,
    decisionId: "plenary",
    ecli: "ECLI:CZ:US:2025:Pl.US.32.25.1",
  },
} as const;

type Resolver = (identifier: string) => unknown;

/** A docket as a reader cites a Czech or Slovak one: at its court. */
const docketAt = ({
  caseNumber,
  court,
}: {
  caseNumber: string;
  court: string;
}) => `${court} ${caseNumber}`;

const answer = (
  resolve: Resolver,
  name: Parameters<CallCaseLawTool>[0],
  args: Record<string, unknown>,
): unknown => {
  if (name === "resolve_case_law_decision") {
    return resolve(String(args["identifier"]));
  }
  const court = args["court"];
  if (court === undefined) {
    // As the deployment answers: court facets only for a search that asks.
    const requested = args["facets"];
    const courtFacets =
      Array.isArray(requested) && requested.includes("court")
        ? {
            court: [
              { courts: [{ value: CONSTITUTIONAL }] },
              { courts: [{ value: SUPREME }] },
            ],
          }
        : null;
    return { facets: courtFacets, results: [] };
  }
  const hit = Object.values(hits).find((entry) => entry.court === court);
  return { facets: null, results: hit ? [hit] : [] };
};

/** A deployment whose search samples `hits` and whose resolver is `resolve`. */
const deployment =
  (resolve: Resolver): CallCaseLawTool =>
  async (name, args) => ({
    type: "ok",
    payload: answer(resolve, name, args),
  });

const resolvedTo = (decisionId: string) => ({
  status: "resolved",
  document: { decisionId },
});

/** The resolver a correct deployment is: every identifier names its decision. */
const exact: Resolver = (identifier) => {
  const hit = Object.values(hits).find(
    (entry) =>
      docketAt(entry) === identifier ||
      entry.ecli.toUpperCase() === identifier.toUpperCase(),
  );
  return hit ? resolvedTo(hit.decisionId) : { status: "not_found" };
};

const outcomeFor = async (resolve: Resolver, country: string) =>
  (await sampleCaseLawIdentities(deployment(resolve))).find(
    (entry) => entry.country === country,
  )?.outcome;

describe("the case-law identity canary", () => {
  test("passes when every docket and ECLI resolves to the decision search found", async () => {
    expect(await outcomeFor(exact, "CZE")).toEqual({
      status: "passed",
      detail:
        "6 identities across 2 courts resolved to the decision search found",
    });
  });

  test("a docket's file listing the decision among its candidates passes", async () => {
    const outcome = await outcomeFor(
      (identifier) =>
        identifier === docketAt(hits[SUPREME])
          ? {
              status: "ambiguous",
              candidates: [
                { decisionId: "sibling" },
                { decisionId: "supreme" },
              ],
            }
          : exact(identifier),
      "CZE",
    );
    expect(outcome?.status).toBe("passed");
  });

  test("fails on a missing sheet, an upper-case ECLI miss, or a list without the decision", async () => {
    const outcome = await outcomeFor((identifier) => {
      if (identifier === docketAt(hits[SUPREME])) {
        return { status: "incomplete_identifier", missing: ["sheet"] };
      }
      if (identifier === hits[CONSTITUTIONAL].ecli.toUpperCase()) {
        return { status: "not_found", reason: "no_exact_identity" };
      }
      if (identifier === docketAt(hits[CONSTITUTIONAL])) {
        return {
          status: "ambiguous",
          candidates: [{ decisionId: "sibling" }],
        };
      }
      return exact(identifier);
    }, "CZE");
    expect(outcome?.status).toBe("failed");
    expect(outcome?.detail).toContain(
      `${SUPREME}: ${SUPREME} 26 Cdo 109/2023 -> incomplete_identifier`,
    );
    expect(outcome?.detail).toContain(
      `${CONSTITUTIONAL}: ECLI:CZ:US:2025:PL.US.32.25.1 -> not_found`,
    );
    expect(outcome?.detail).toContain(
      `${CONSTITUTIONAL}: ${CONSTITUTIONAL} Pl.ÚS 32/25 -> ambiguous without it`,
    );
  });

  test("a docket is asked at its court, never bare across courts", async () => {
    // The same docket at other courts is another case file, and a bare
    // docket's candidate list is capped: it need not list the decision.
    const asked: string[] = [];
    const outcome = await outcomeFor((identifier) => {
      asked.push(identifier);
      return identifier === hits[SUPREME].caseNumber
        ? {
            status: "ambiguous",
            candidateSet: "truncated",
            candidates: [{ decisionId: "elsewhere" }],
          }
        : exact(identifier);
    }, "CZE");
    expect(outcome?.status).toBe("passed");
    expect(asked).toContain(docketAt(hits[SUPREME]));
    expect(asked).not.toContain(hits[SUPREME].caseNumber);
  });

  test("a docket its court does not hold fails", async () => {
    const outcome = await outcomeFor(
      (identifier) =>
        identifier === docketAt(hits[SUPREME])
          ? { status: "not_found", reason: "not_at_this_court" }
          : exact(identifier),
      "CZE",
    );
    expect(outcome?.status).toBe("failed");
    expect(outcome?.detail).toContain(
      `${SUPREME}: ${docketAt(hits[SUPREME])} -> not_found`,
    );
  });

  test("an ECLI never passes as a candidate list", async () => {
    const outcome = await outcomeFor(
      (identifier) =>
        identifier === hits[SUPREME].ecli
          ? { status: "ambiguous", candidates: [{ decisionId: "supreme" }] }
          : exact(identifier),
      "CZE",
    );
    expect(outcome?.status).toBe("failed");
  });

  test("a court its facet names that yields no decision fails", async () => {
    const empty: CallCaseLawTool = async (name, args) =>
      name === "search_case_law" && args["court"] === SUPREME
        ? { type: "ok", payload: { facets: null, results: [] } }
        : await deployment(exact)(name, args);
    const outcome = (await sampleCaseLawIdentities(empty)).find(
      (entry) => entry.country === "CZE",
    )?.outcome;
    expect(outcome?.status).toBe("failed");
    expect(outcome?.detail).toContain(`${SUPREME}: no decision`);
  });

  test("a court sample from another court fails", async () => {
    const unfiltered: CallCaseLawTool = async (name, args) =>
      name === "search_case_law" && args["court"] === SUPREME
        ? {
            type: "ok",
            payload: { facets: null, results: [hits[CONSTITUTIONAL]] },
          }
        : await deployment(exact)(name, args);
    const outcome = (await sampleCaseLawIdentities(unfiltered)).find(
      (entry) => entry.country === "CZE",
    )?.outcome;
    expect(outcome?.status).toBe("failed");
    expect(outcome?.detail).toContain(`${SUPREME}: sampled ${CONSTITUTIONAL}`);
  });

  test("a court its facet names by another spelling of the same court passes", async () => {
    const storedSpelling = "Nejvyšší soud České republiky";
    const respelled: CallCaseLawTool = async (name, args) => {
      if (name !== "search_case_law") {
        return await deployment(exact)(name, args);
      }
      if (args["court"] === undefined) {
        return {
          type: "ok",
          payload: {
            facets: { court: [{ courts: [{ value: storedSpelling }] }] },
            results: [],
          },
        };
      }
      return {
        type: "ok",
        payload: {
          facets: null,
          results: args["court"] === storedSpelling ? [hits[SUPREME]] : [],
        },
      };
    };
    const outcome = (await sampleCaseLawIdentities(respelled)).find(
      (entry) => entry.country === "CZE",
    )?.outcome;
    expect(outcome?.status).toBe("passed");
  });

  test("a court sampled without an ECLI is named as docket only", async () => {
    const withoutEcli: CallCaseLawTool = async (name, args) =>
      name === "search_case_law" && args["court"] === SUPREME
        ? {
            type: "ok",
            payload: {
              facets: null,
              results: [{ ...hits[SUPREME], ecli: null }],
            },
          }
        : await deployment(exact)(name, args);
    expect(
      (await sampleCaseLawIdentities(withoutEcli)).find(
        (entry) => entry.country === "CZE",
      )?.outcome,
    ).toEqual({
      status: "passed",
      detail: `4 identities across 2 courts resolved to the decision search found; docket only (no ECLI sampled): ${SUPREME}`,
    });
  });

  test("the seed search asks for court facets", async () => {
    const seeds: unknown[] = [];
    const recording: CallCaseLawTool = async (name, args) => {
      if (name === "search_case_law" && args["court"] === undefined) {
        seeds.push(args["facets"]);
      }
      return await deployment(exact)(name, args);
    };
    await sampleCaseLawIdentities(recording);
    expect(seeds.length).toBeGreaterThan(0);
    for (const facets of seeds) {
      expect(facets).toContain("court");
    }
  });

  test("a country whose search is closed has nothing to sample", async () => {
    expect((await outcomeFor(exact, "AUT"))?.status).toBe("not_applicable");
  });

  test("a search still running is followed by its continuation token", async () => {
    const correct = deployment(exact);
    const followed: Record<string, unknown>[] = [];
    const outcome = (
      await sampleCaseLawIdentities(async (name, args) => {
        const court = args["court"];
        if (name !== "search_case_law" || typeof court !== "string") {
          return await correct(name, args);
        }
        if (args["continuation_token"] === undefined) {
          return {
            type: "ok",
            payload: {
              status: "running",
              continuationToken: `token-${court}`,
              retryAfterMs: 0,
            },
          };
        }
        followed.push(args);
        return await correct(name, args);
      })
    ).find((entry) => entry.country === "CZE")?.outcome;
    expect(outcome?.status).toBe("passed");
    expect(new Set(followed.map((args) => args["continuation_token"]))).toEqual(
      new Set([`token-${CONSTITUTIONAL}`, `token-${SUPREME}`]),
    );
  });

  test("a search that never finishes fails instead of reading as unreadable", async () => {
    const correct = deployment(exact);
    const outcome = (
      await sampleCaseLawIdentities(async (name, args) =>
        name === "search_case_law" && args["court"] === SUPREME
          ? {
              type: "ok",
              payload: {
                status: "running",
                continuationToken: "token",
                retryAfterMs: 0,
              },
            }
          : await correct(name, args),
      )
    ).find((entry) => entry.country === "CZE")?.outcome;
    expect(outcome?.status).toBe("failed");
    expect(outcome?.detail).toContain(`${SUPREME}: search still running after`);
  });

  test("the last follow-up's wait is not spent once the budget is gone", async () => {
    const correct = deployment(exact);
    const waits: number[] = [];
    const outcome = (
      await sampleCaseLawIdentities(
        async (name, args) => {
          if (
            name !== "search_case_law" ||
            args["country"] !== "CZE" ||
            args["court"] !== SUPREME
          ) {
            return await correct(name, args);
          }
          // Each token counts the follow-ups so far; the answer to the
          // tenth, the last the budget allows, asks for its own wait.
          const token = args["continuation_token"];
          const followUps = typeof token === "string" ? Number(token) : 0;
          return {
            type: "ok",
            payload: {
              status: "running",
              continuationToken: String(followUps + 1),
              retryAfterMs: followUps === 10 ? 5000 : 1,
            },
          };
        },
        {
          wait: async (milliseconds) => {
            waits.push(milliseconds);
          },
        },
      )
    ).find((entry) => entry.country === "CZE")?.outcome;
    expect(outcome?.detail).toContain(`${SUPREME}: search still running after`);
    expect(waits).toEqual(Array.from({ length: 10 }, () => 1));
  });
  test("calls across countries share one bound on calls in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    const callTool: CallCaseLawTool = async (name, args) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight -= 1;
      return { type: "ok", payload: answer(exact, name, args) };
    };
    await sampleCaseLawIdentities(callTool);
    expect(peak).toBeLessThanOrEqual(4);
  });
});
