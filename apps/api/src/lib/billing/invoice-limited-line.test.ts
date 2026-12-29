import { expect, test } from "bun:test";

import { limitedLine } from "@/api/lib/billing/invoice-lines";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";

const matter = createSafeId<"workspace">();
const storedLine = (position: number, workspaceId = matter) => ({
  id: createSafeId<"invoiceLine">(),
  position,
  workspaceId,
  description: `Line ${String(position)}`,
  netAmount: cents(-1000 * (position + 1)),
  vatRateBps: 1900,
  vatTreatment: "domestic_vat" as const,
});

test("the last line is the last by position, however the lines are read", () => {
  const limited = limitedLine(
    [storedLine(2), storedLine(0), storedLine(1)],
    undefined,
  );
  expect(limited).toMatchObject({ line: "last", index: 2 });
  expect(limited?.lines[2]?.description).toBe("Line 2");
});

test("a changed line is named in any matter", () => {
  const other = storedLine(1, createSafeId<"workspace">());
  expect(limitedLine([other, storedLine(0)], other.id)).toMatchObject({
    line: "changed",
    index: 1,
  });
});

test("no last line is named across matters, or without lines", () => {
  const other = storedLine(1, createSafeId<"workspace">());
  expect(limitedLine([storedLine(0), other], undefined)).toBeUndefined();
  expect(limitedLine([], undefined)).toBeUndefined();
});
