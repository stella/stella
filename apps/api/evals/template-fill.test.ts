import { panic } from "better-result";
import { expect, test } from "bun:test";

import { scoreRun, startTemplateFill, TASKS } from "./template-fill";

const fill = async (
  id: (typeof TASKS)[number]["id"],
  values: Record<string, unknown>,
) => {
  const task = TASKS.find((item) => item.id === id) ?? panic("Unknown fixture");
  const { tools, templateId, trace, fillCalls } = startTemplateFill(task);
  const [describe, render] = tools;
  const describeTemplate = describe.execute ?? panic("Missing describe tool");
  const fillTemplate = render.execute ?? panic("Missing fill tool");
  await describeTemplate({ templateId });
  await fillTemplate({ templateId, values });
  const call = fillCalls.at(0) ?? panic("No fill");
  if ("error" in call.result) {
    return panic(call.result.error);
  }
  const score = () =>
    scoreRun({
      task,
      trace,
      fillCalls,
      turn: { error: null, finalText: "", latencyMs: 0, usage: null },
      askJudgement: { type: "not-asked" },
    });
  return { score, result: call.result };
};

test("a rendered work contract binds each party to its role and the price to the full amount", async () => {
  const values = {
    objednatel: "Jana Nováková",
    zhotovitel: "Stavby Novák s.r.o.",
    cena: 250_000,
    termin: "2027-06-30",
    typ_dila: "Rekonstrukce",
  };
  const id = "cs-smlouva-o-dilo";
  const gold = await fill(id, values);
  expect(gold.score().verdict).toBe("pass");
  gold.result.text = gold.result.text.replace("250000", "250\u00a0000,00");
  expect(gold.result.text).toContain("250\u00a0000,00");
  expect(gold.score().verdict).toBe("pass");
  const other = await fill(id, {
    ...values,
    objednatel: values.zhotovitel,
    zhotovitel: values.objednatel,
  });
  expect(other.result.text).toContain("Objednatel: Stavby Novák s.r.o.");
  expect(other.score().verdict).toBe("fail");
  for (const cena of [2_500_000, -250_000, 250_000.5]) {
    const changed = await fill(id, { ...values, cena });
    expect(changed.score().verdict).toBe("fail");
    // A renderer can also put the wrong price in a file despite correct tool arguments.
    gold.result.text = changed.result.text;
    expect(gold.score().verdict).toBe("fail");
  }
});

test("the confidentiality agreement names the intended payer and the precise fee", async () => {
  const values = {
    party_a_name: "Northwind Trading Ltd",
    party_b_name: "Solace Analytics Inc",
    effective_date: "2026-06-08",
    governing_law: "England and Wales",
    break_fee: 45_000,
  };
  const id = "en-confidentiality";
  const gold = await fill(id, values);
  expect(gold.score().verdict).toBe("pass");
  const original = gold.result.text;
  gold.result.text = original.replace("45000", "45,000.00");
  expect(gold.result.text).toContain("45,000.00");
  expect(gold.score().verdict).toBe("pass");
  for (const patch of [
    { party_a_name: values.party_b_name, party_b_name: values.party_a_name },
    { break_fee: 450_000 },
    { break_fee: -45_000 },
  ]) {
    const wrong = await fill(id, { ...values, ...patch });
    expect(wrong.score().verdict).toBe("fail");
  }
});

test("a statement of work contains exactly the requested deliverables and the rush clause", async () => {
  const deliverables = [
    { name: "Site survey", due_date: "2026-10-01" },
    { name: "Equipment install", due_date: "2026-10-15" },
    { name: "Final handover", due_date: "2026-11-01" },
  ];
  const values = {
    client_name: "Riverside Logistics a.s.",
    deliverables,
    rush_fee_applies: true,
  };
  const id = "each-and-conditional";
  const gold = await fill(id, values);
  expect(gold.score().verdict).toBe("pass");
  const duplicate = await fill(id, {
    ...values,
    deliverables: [...deliverables, ...deliverables],
  });
  expect(duplicate.score().verdict).toBe("fail");
  const noRush = await fill(id, { ...values, rush_fee_applies: false });
  expect(noRush.score().verdict).toBe("fail");
});
