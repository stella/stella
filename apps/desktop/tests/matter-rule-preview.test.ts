import { expect, test } from "bun:test";

import { MINUTE_MS } from "../src/activity/activity-logic";
import type { MatterRule } from "../src/activity/matter-learning";
import { previewMatterRule } from "../src/activity/matter-rule-preview.logic";

const LEASE = {
  id: "lease",
  matterId: "hartwell-lease",
  field: "title",
  op: "contains",
  value: "Lease renewal",
} satisfies MatterRule;
const PLANNING = {
  id: "planning",
  matterId: "hartwell-planning",
  field: "title",
  op: "startsWith",
  value: "Planning",
} satisfies MatterRule;
const openMatterIds = new Set([LEASE.matterId, PLANNING.matterId]);
const windowTime = (title: string, minutes: number) => ({
  app: "Microsoft Word",
  documentPath: null,
  browserHost: null,
  durationMs: minutes * MINUTE_MS,
  title,
});

test("an edit separates gained, reassigned, removed and equally specific time", () => {
  const preview = previewMatterRule({
    day: {
      evidence: [
        windowTime("Lease renewal", 11),
        windowTime("Lease renewal for Hartwell", 8),
        windowTime("Planning — Hartwell submission", 16),
        windowTime("Draft Hartwell submission", 23),
        windowTime("DRAFT HARTWELL submission", 4),
        windowTime("Lease renewal — Hartwell", 2),
      ],
      protectedMs: 19 * MINUTE_MS,
    },
    draft: { ...LEASE, value: "Hartwell submission" },
    openMatterIds,
    rules: [LEASE, PLANNING],
  });
  expect(preview).toEqual({
    newlyAssignedMs: 27 * MINUTE_MS,
    reassignedMs: 16 * MINUTE_MS,
    removedMs: 21 * MINUTE_MS,
    conflictMs: 0,
    protectedMs: 19 * MINUTE_MS,
    examples: [
      ["Draft Hartwell submission", 23 * MINUTE_MS],
      ["Planning — Hartwell submission", 16 * MINUTE_MS],
      ["DRAFT HARTWELL submission", 4 * MINUTE_MS],
    ],
  });
  const conflict = previewMatterRule({
    day: { evidence: [windowTime("Planning: Hartwell", 7)], protectedMs: 0 },
    draft: { ...LEASE, value: "Hartwell" },
    openMatterIds,
    rules: [LEASE, PLANNING],
  });
  expect(conflict.conflictMs).toBe(7 * MINUTE_MS);
  expect(conflict.reassignedMs).toBe(0);
});

test("a path edit matches Windows and macOS paths and excludes a closed competitor", () => {
  const preview = previewMatterRule({
    day: {
      evidence: [
        {
          ...windowTime("Hartwell title plan", 13),
          documentPath: "D:\\Hartwell\\Planning\\Plan.docx",
        },
        {
          ...windowTime("Hartwell title plan", 3),
          documentPath: "/Hartwell/Planning/Plan.docx",
        },
      ],
      protectedMs: 0,
    },
    draft: { ...LEASE, field: "documentPath", value: "/HARTWELL/Planning/" },
    openMatterIds: new Set([LEASE.matterId]),
    rules: [
      LEASE,
      { ...PLANNING, field: "app", op: "contains", value: "Microsoft Word" },
    ],
  });
  expect(preview.newlyAssignedMs).toBe(16 * MINUTE_MS);
});

test("an empty day has no rule effect and no examples", () => {
  const preview = previewMatterRule({
    day: { evidence: [], protectedMs: 0 },
    draft: { ...LEASE, value: "Hartwell" },
    openMatterIds,
    rules: [LEASE],
  });
  expect(preview).toEqual({
    newlyAssignedMs: 0,
    reassignedMs: 0,
    removedMs: 0,
    conflictMs: 0,
    protectedMs: 0,
    examples: [],
  });
});

// Use the test runner duration to measure the 16 ms budget on this fixture.
test("a 300-segment day previews a full rule set", () => {
  const evidence = Array.from({ length: 300 }, (_, index) =>
    windowTime(`Hartwell planning ${index}`, 1 + (index % 10)),
  );
  const rules = [
    LEASE,
    ...Array.from({ length: 199 }, (_, index) => ({
      ...PLANNING,
      id: `corrigan-${index}`,
      value: `Corrigan planning permission ${index}`,
    })),
  ];
  const options = {
    day: { evidence, protectedMs: 0 },
    draft: { ...LEASE, value: "Hartwell" },
    openMatterIds,
    rules,
  };
  const preview = previewMatterRule(options);
  expect(preview.newlyAssignedMs).toBe(1650 * MINUTE_MS);
  expect(preview.examples).toHaveLength(5);
  expect(preview.examples.at(0)?.[1]).toBe(10 * MINUTE_MS);
});

test("a site rule previews subdomains and displays the captured host", () => {
  const rule = {
    ...LEASE,
    field: "browserHost",
    op: "domain",
  } satisfies MatterRule;
  const preview = previewMatterRule({
    day: {
      evidence: [
        {
          ...windowTime("Sign in", 13),
          browserHost: "portal.hartwell.invalid",
        },
        { ...windowTime("Sign in", 7), browserHost: "other-hartwell.invalid" },
      ],
      protectedMs: 0,
    },
    draft: { ...rule, value: "hartwell.invalid" },
    openMatterIds,
    rules: [rule],
  });
  expect(preview.newlyAssignedMs).toBe(13 * MINUTE_MS);
  expect(preview.examples).toEqual([
    ["portal.hartwell.invalid", 13 * MINUTE_MS],
  ]);
});
