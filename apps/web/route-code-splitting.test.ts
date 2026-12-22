import { Panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  delegatedPendingRouteIds,
  readDelegatedPendingRouteId,
} from "./route-code-splitting";

const IMPORT = `import { LeafPendingView } from "@/routes/-route-pending-view";\n`;
const LAYOUT = `${IMPORT}export const Route = createFileRoute("/x")({ component: X, pendingComponent: LeafPendingView });`;

describe("a layout's delegated pending view", () => {
  test.each([
    ["one line", LAYOUT],
    [
      "a comment behind it",
      `${IMPORT}export const Route = createFileRoute("/x")({
  pendingComponent: LeafPendingView, // the page's own
});`,
    ],
    [
      "a line break before it",
      `${IMPORT}export const Route = createFileRoute(
  "/x",
)({
  pendingComponent:
    LeafPendingView
});`,
    ],
  ])("is read with %s", (_form, source) => {
    expect(readDelegatedPendingRouteId("x/route.tsx", source)).toBe("/x");
  });

  const route = (pending: string) =>
    `export const Route = createFileRoute("/x")({ pendingComponent: ${pending} });`;
  test.each([
    [
      "an alias",
      `import { LeafPendingView as View } from "@/routes/-route-pending-view";\n${route("View")}`,
    ],
    ["a constant", `${IMPORT}const View = LeafPendingView;\n${route("View")}`],
    ["a wrapper", `${IMPORT}${route("() => <LeafPendingView />")}`],
    ["a call", `${IMPORT}${route("framed(LeafPendingView)")}`],
    [
      "a namespace import",
      `import * as views from "@/routes/-route-pending-view";\n${route("views.LeafPendingView")}`,
    ],
    [
      "a lazy route",
      `${IMPORT}export const Route = createLazyFileRoute("/x")({ pendingComponent: LeafPendingView });`,
    ],
    [
      "options held elsewhere",
      `${IMPORT}const options = { pendingComponent: LeafPendingView };\nexport const Route = createFileRoute("/x")(options);`,
    ],
    [
      "a computed id",
      `${IMPORT}export const Route = createFileRoute(ID)({ pendingComponent: LeafPendingView });`,
    ],
    ["an unused import", `${IMPORT}${route("XPending")}`],
  ])("stops the build with the file's name for %s", (_form, source) => {
    const read = () => readDelegatedPendingRouteId("x/route.tsx", source);
    expect(read).toThrow(Panic);
    expect(read).toThrow("x/route.tsx");
  });

  test("is not read from a comment or from text", () => {
    expect(
      readDelegatedPendingRouteId(
        "x/route.tsx",
        `/* pendingComponent: LeafPendingView, */
export const Route = createFileRoute("/x")({ pendingComponent: XPending, context: () => "see LeafPendingView" });`,
      ),
    ).toBeUndefined();
  });

  test("is looked for in the files the route generator reads", async () => {
    const routesDirectory = await mkdtemp(path.join(tmpdir(), "routes-"));
    const unreadable = `${IMPORT}export const Route = framed(LeafPendingView);`;
    const files = {
      "__root.tsx": "export const Route = createRootRoute();",
      "x/route.ts": LAYOUT,
      "dev/route.tsx": LAYOUT.replace('"/x"', '"/dev"'),
      "x/-components/helper.tsx": unreadable,
      "-shared/route.tsx": unreadable,
      "x/route.test.tsx": `${IMPORT}createRoute({ pendingComponent: framed(LeafPendingView) });`,
    };
    try {
      for (const [file, source] of Object.entries(files)) {
        const target = path.join(routesDirectory, file);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, source);
      }
      expect(
        await delegatedPendingRouteIds({ command: "build", routesDirectory }),
      ).toEqual(new Set(["/x"]));
      expect(
        await delegatedPendingRouteIds({ command: "serve", routesDirectory }),
      ).toEqual(new Set(["/x", "/dev"]));
    } finally {
      await rm(routesDirectory, { recursive: true, force: true });
    }
  });
});
