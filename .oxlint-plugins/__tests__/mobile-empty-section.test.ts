import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const lint = async (source: string) =>
  await lintSingleRule("mobile-empty-section", source, {
    cwd: "scratch",
    sourcePath: "apps/mobile/src/components/matter-overview.tsx",
  });

test("reports a page's empty card under a section's heading", async () => {
  expect(
    await lint(
      'export const A = ({ none }) => <><ListGroupHeader>Tasks</ListGroupHeader>{none ? <EmptyCard title="None" /> : null}</>;',
    ),
  ).toEqual([1]);
});

test.each([
  'export const A = () => <><ListGroupHeader>Tasks</ListGroupHeader><EmptySection title="None" /></>;',
  'export const A = () => <EmptyCard title="None" />;',
  'export const A = ({ none }) => { if (none) { return <EmptyCard title="None" />; } return <ListGroupHeader>Tasks</ListGroupHeader>; };',
])(
  "accepts one line in a section, and a card on its own page: %s",
  async (source) => {
    expect(await lint(source)).toEqual([]);
  },
);
