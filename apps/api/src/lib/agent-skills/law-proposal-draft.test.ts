import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { toSafeId } from "@/api/lib/branded-types";
import { inlineScriptWarning } from "@/api/lib/legal-search/legislation-inline-script";
import { LIMITS } from "@/api/lib/limits";
import { runDispatchCheck } from "@/api/tests/helpers/dispatch-check";
import { answeredInCloud } from "@/api/tests/helpers/law-suggestions";

import {
  countRequests,
  draftSkillLawProposal,
  type GenerateLawRevision,
} from "./law-proposal-draft";

const citation = "§ 204/1 o. s. ř.";
const original = `Lhůta činí 15 dnů podle ${citation}`;
const revised = `Lhůta činí 30 dnů podle ${citation}`;
const summary = "Lhůta pro odvolání byla prodloužena.";
const input = {
  organizationId: toSafeId<"organization">("org-appeal"),
  userId: toSafeId<"user">("reviewer"),
  body: original,
  passages: [`L1:${String(original.indexOf("§") + 1)}`],
  evidence: {
    provision: citation,
    previously: "Odvolání se podává do patnácti dnů.",
    now: "Odvolání se podává do třiceti dnů.",
    inForce: "2099-01-01",
    transitional: null,
  },
  startCall: async () => await Promise.resolve(true),
};

const answer =
  (object: unknown): GenerateLawRevision =>
  async () =>
    await Promise.resolve(answeredInCloud(object));

describe("proposals prompted by a change in the law", () => {
  test("only cited lines reach generation and change, once per line, in document order", async () => {
    const transitional =
      "Dříve zahájená řízení se dokončí\npodle dosavadních předpisů.";
    const lines = [
      "---",
      `description: ${citation}`,
      "---",
      citation,
      "Zkontroluj podpis.",
      original,
      "",
    ];
    const body = lines.join("\r\n");
    const result = await draftSkillLawProposal(
      {
        ...input,
        body,
        passages: [
          `L6:${String(original.indexOf("§") + 1)}`,
          "L4:1",
          "L4:1",
          "L2:14",
        ],
        evidence: { ...input.evidence, transitional },
      },
      async ({ prompt, organizationId, userId }) => {
        expect(organizationId).toBe(input.organizationId);
        expect(userId).toBe(input.userId);
        expect(prompt).toBe(
          JSON.stringify({
            provision: citation,
            previously: input.evidence.previously,
            now: input.evidence.now,
            inForce: input.evidence.inForce,
            ...inlineScriptWarning({ powerOnLine: false }),
            lines: [citation, original],
          }),
        );
        return await Promise.resolve(
          answeredInCloud({ replacements: [revised, revised], summary }),
        );
      },
    );
    expect(result.unwrap("valid proposal")).toEqual({
      body: lines
        .with(3, `${revised} “${transitional}”`)
        .with(5, revised)
        .join("\r\n"),
      summary,
      execution: answeredInCloud(null).value.execution,
    });
  });

  test.each([
    {
      at: "the new wording",
      now: "Do 30 dnů, nejvýše 3 × 106 Bq.",
      power: true,
    },
    {
      at: "the earlier wording",
      now: "Odvolání se podává do 30 dnů.",
      previously: "1 bar = 105 Pa",
      power: true,
    },
    { at: "neither wording", now: "Nejvýše 25 m2.", power: false },
  ])(
    "a power in $at: the prompt notes it",
    async ({ now, power, previously }) => {
      const prompts: string[] = [];
      const result = await draftSkillLawProposal(
        {
          ...input,
          evidence: {
            ...input.evidence,
            now,
            previously: previously ?? input.evidence.previously,
          },
        },
        async ({ prompt }) => {
          prompts.push(prompt);
          return await Promise.resolve(
            answeredInCloud({ replacements: [revised], summary }),
          );
        },
      );
      expect(result.isOk()).toBe(true);
      expect(prompts.map((prompt): unknown => JSON.parse(prompt))).toEqual([
        expect.objectContaining(inlineScriptWarning({ powerOnLine: power })),
      ]);
    },
  );

  test.each([
    "3 × 106 Bq",
    "3 × 10⁶ Bq",
    "3 x 10^6 Bq",
    "106 Bq",
    "3 000 000 Bq",
    "3.000.000 Bq",
    "3000000 Bq",
    "3e6 Bq",
    "3 mil. Bq",
  ])(
    "an answer that writes the power as %s keeps that line and says so",
    async (written) => {
      const result = await draftSkillLawProposal(
        {
          ...input,
          body: `${original}\n${original}`,
          passages: [1, 2].map(
            (line) => `L${line}:${original.indexOf("§") + 1}`,
          ),
          evidence: { ...input.evidence, now: "Lhůta 30 dnů, do 3 × 106 Bq." },
        },
        answer({
          replacements: [`Nejvýše ${written} podle ${citation}`, revised],
          summary,
        }),
      );
      const draft = result.unwrap("valid proposal");
      expect(draft.body).toBe(`${original}\n${revised}`);
      expect(draft.summary).toStartWith(`${summary} Řádek`);
      expect(draft.summary).toContain("ověřte v úředním znění");
    },
  );

  test("a number the new wording also states outside its power passes", async () => {
    const next = `Lhůta činí 30 dnů od úhrady 250 Kč podle ${citation}`;
    const told = "Od 1. 1. 2099 je lhůta podle § 204 místo 15 dnů 30 dnů.";
    const result = await draftSkillLawProposal(
      {
        ...input,
        evidence: {
          ...input.evidence,
          now: "Lhůta je 30 dnů od úhrady 250 Kč, do 3 × 106 Bq.",
        },
      },
      answer({ replacements: [next], summary: told }),
    );
    expect(result.unwrap("valid proposal")).toMatchObject({
      body: next,
      summary: told,
    });
  });

  test.each([
    { now: "Nejvýše 5 × 105 až 106 KTJ/ml.", line: "Nejvýše 106 KTJ/ml" },
    { now: "Od 3 × 105 do 107 buněk.", line: "Do 107 buněk" },
  ])("a second power in $now is not taken for a number", async (given) => {
    const result = await draftSkillLawProposal(
      { ...input, evidence: { ...input.evidence, now: given.now } },
      answer({ replacements: [`${given.line} podle ${citation}`], summary }),
    );
    expect(result).toMatchObject({ error: { reason: "figure_unclear" } });
  });

  test.each([
    { stored: "summary", told: "Limit je nově 106 Bq.", transitional: null },
    { stored: "summary", told: "Limit je 3 000 000 Bq.", transitional: null },
    { stored: "transitional text", transitional: "Dosud 2 × 106 Bq." },
  ])(
    "a $stored with a figure to look at is not stored",
    async ({ told = summary, transitional }) => {
      const result = await draftSkillLawProposal(
        {
          ...input,
          evidence: {
            ...input.evidence,
            now: "Lhůta 30 dnů, do 3 × 106 Bq.",
            transitional,
          },
        },
        answer({ replacements: [revised], summary: told }),
      );
      expect(result).toMatchObject({ error: { reason: "figure_unclear" } });
    },
  );

  test.each([
    { case: "kept by the check", line: `Do 3 000 000 Bq podle ${citation}` },
    { case: "left by the model", line: original },
  ])("a figure to look at is not an unchanged law: $case", async ({ line }) => {
    const result = await draftSkillLawProposal(
      { ...input, evidence: { ...input.evidence, now: "Do 3 × 106 Bq." } },
      answer({ replacements: [line], summary }),
    );
    expect(result).toMatchObject({ error: { reason: "figure_unclear" } });
  });

  test("a power the line already held does not hold its change back", async () => {
    const held = `Do 3 × 106 Bq činí lhůta 15 dnů podle ${citation}`;
    const changed = held.replace("15", "30");
    const result = await draftSkillLawProposal(
      {
        ...input,
        body: held,
        passages: [`L1:${held.indexOf("§") + 1}`],
        evidence: { ...input.evidence, now: "Lhůta 30 dnů, do 3 × 106 Bq." },
      },
      answer({ replacements: [changed], summary }),
    );
    expect(result.unwrap("valid proposal")).toMatchObject({
      body: changed,
      summary,
    });
  });

  test("a power in the wording that ended is not told as a number", async () => {
    const evidence = {
      ...input.evidence,
      now: "Limit se zrušuje.",
      previously: "Nejvýše 3 × 106 Bq.",
    };
    const told = await draftSkillLawProposal(
      { ...input, evidence },
      answer({
        replacements: [`Dřívější limit 106 Bq podle ${citation} odpadl`],
        summary: "Zrušen dřívější limit 106 Bq.",
      }),
    );
    expect(told).toMatchObject({ error: { reason: "figure_unclear" } });

    const next = `Limit podle ${citation} odpadl`;
    const plain = await draftSkillLawProposal(
      { ...input, evidence },
      answer({ replacements: [next], summary }),
    );
    expect(plain.unwrap("valid proposal")).toMatchObject({
      body: next,
      summary,
    });
  });

  test.each([
    "3. 7. 2099",
    "03.07.2099",
    "3. července 2099",
    "3. VII. 2099",
    "3 July 2099",
    "July 3, 2099",
    "2099-07-03",
  ])(
    "the day a wording takes effect is no doubtful number: %s",
    async (day) => {
      const next = `Od ${day} činí lhůta 30 dnů podle ${citation}`;
      const draft = async (line: string, told: string) =>
        await draftSkillLawProposal(
          {
            ...input,
            evidence: {
              ...input.evidence,
              inForce: "2099-07-03",
              now: "Lhůta 30 dnů, do 3 × 106 Bq.",
            },
          },
          answer({ replacements: [line], summary: told }),
        );
      const dated = `Platí od ${day}.`;
      expect((await draft(next, dated)).unwrap("valid proposal")).toMatchObject(
        {
          body: next,
          summary: dated,
        },
      );
      // The day excuses itself, never a factor that equals one of its numbers.
      const factor = await draft(
        `Nejvýše 3 Bq od ${day} podle ${citation}`,
        summary,
      );
      expect(factor).toMatchObject({ error: { reason: "figure_unclear" } });
      const since = await draft(
        `Nejvýše 3 from 2099 podle ${citation}`,
        summary,
      );
      expect(since).toMatchObject({ error: { reason: "figure_unclear" } });
    },
  );

  test("the two wordings are read apart", async () => {
    const next = `Do 10 dnů podle ${citation}`;
    const result = await draftSkillLawProposal(
      {
        ...input,
        evidence: {
          ...input.evidence,
          now: "Nejvýše 3 × 105 Bq, lhůta 10",
          previously: "(1) Staré znění.",
        },
      },
      answer({ replacements: [next], summary }),
    );
    expect(result.unwrap("valid proposal")).toMatchObject({
      body: next,
      summary,
    });
  });

  test("an undated amendment supplies no date or transitional text", async () => {
    const result = await draftSkillLawProposal(
      { ...input, evidence: { ...input.evidence, inForce: null } },
      answer({ replacements: [revised], summary }),
    );
    expect(result.unwrap("undated proposal").body).toBe(revised);
  });

  test("invalid, stale and frontmatter anchors never reach generation", async () => {
    const body = ["---", citation, "---", citation, "§ 204/2 OSŘ"].join("\n");
    let calls = 0;
    const generate = async () => {
      calls += 1;
      return await Promise.resolve(
        answeredInCloud({ replacements: [revised], summary }),
      );
    };
    for (const passage of [
      "L2:1",
      "L4:9",
      "L5:1",
      "L6:1",
      "L0:1",
      "4",
      "L4:0",
    ]) {
      const result = await draftSkillLawProposal(
        {
          ...input,
          body,
          passages: passage === "L2:1" ? [passage] : ["L4:1", passage],
        },
        generate,
      );
      expect(result).toMatchObject({ error: { reason: "stale_passage" } });
    }
    expect(calls).toBe(0);
  });

  test("the model cannot change citation targets, add lines, or exceed the proposal limits", async () => {
    for (const malformed of [
      null,
      { replacements: [revised], summary, transitional: "Nové pravidlo" },
      { replacements: [revised, original], summary },
      { replacements: ["Bez odkazu."], summary },
      { replacements: [revised.replace("204/1", "204/2")], summary },
      { replacements: [`${revised}\nDalší krok.`], summary },
      { replacements: [revised], summary: " " },
      {
        replacements: [revised],
        summary: "a".repeat(LIMITS.agentSkillProposalSummaryMaxChars + 1),
      },
      { replacements: [revised], summary: 7 },
      { replacements: [revised], summary: "\0" },
    ]) {
      const result = await draftSkillLawProposal(input, answer(malformed));
      expect(result).toMatchObject({ error: { reason: "invalid_output" } });
    }
    const overflow = await draftSkillLawProposal(
      {
        ...input,
        evidence: {
          ...input.evidence,
          transitional: "a".repeat(LIMITS.agentSkillBodyMaxChars),
        },
      },
      answer({ replacements: [revised], summary }),
    );
    expect(overflow).toMatchObject({ error: { reason: "invalid_output" } });
  });

  test("a draft that may not start a call sends nothing and keeps its try", async () => {
    let sent = 0;
    const held = await draftSkillLawProposal(
      { ...input, startCall: async () => await Promise.resolve(false) },
      async ({ beforeEachDispatch }) => {
        await runDispatchCheck(beforeEachDispatch);
        sent += 1;
        return answeredInCloud({ replacements: [revised], summary });
      },
    );
    expect(held).toMatchObject({ error: { reason: "held" } });
    expect(sent).toBe(0);
  });

  test("a repair the switch, the key or the day no longer allows is not sent", async () => {
    let left = 1;
    let sent = 0;
    const stopped = await draftSkillLawProposal(
      {
        ...input,
        startCall: async () => {
          left -= 1;
          return await Promise.resolve(left >= 0);
        },
      },
      async ({ beforeEachDispatch }) => {
        for (;;) {
          // db-await-in-loop: a request and its repairs leave one by one
          await runDispatchCheck(beforeEachDispatch);
          sent += 1;
        }
      },
    );
    // One request left, so the try is spent.
    expect(stopped).toMatchObject({ error: { reason: "generation_failed" } });
    expect(sent).toBe(1);
  });

  test("every model request counts, the first one included", async () => {
    let left = 2;
    const { check, sent } = countRequests(async () => {
      left -= 1;
      return await Promise.resolve(left >= 0);
    });
    await runDispatchCheck(check);
    await runDispatchCheck(check);
    expect(await rejectionOf(runDispatchCheck(check))).toMatchObject({
      message: "The caller refused a model request before it was sent",
    });
    expect(sent()).toBe(2);
  });

  test("unchanged, failed and cancelled runs produce separate outcomes", async () => {
    const unchanged = await draftSkillLawProposal(
      input,
      answer({ replacements: [original], summary }),
    );
    expect(unchanged).toMatchObject({ error: { reason: "unchanged" } });

    const failed = await draftSkillLawProposal(input, async () => {
      throw new TypeError("Completion unavailable");
    });
    expect(failed).toMatchObject({ error: { reason: "generation_failed" } });

    const controller = new AbortController();
    const cancelled = await draftSkillLawProposal(
      { ...input, signal: controller.signal },
      async () => {
        controller.abort();
        return await Promise.resolve(
          answeredInCloud({ replacements: [revised], summary }),
        );
      },
    );
    expect(cancelled).toMatchObject({ error: { reason: "cancelled" } });
  });
});
