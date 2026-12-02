import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const PLUGIN = "public-site-links";

describe("no-public-site-literal", () => {
  const lint = async (source: string, sourcePath = "apps/web/src/a.ts") =>
    await lintSingleRule("no-public-site-literal", source, {
      plugin: PLUGIN,
      sourcePath,
    });

  test("rejects a site address in a string, template or JSX attribute", async () => {
    const source = [
      'export const a = "https://stll.app";',
      'export const b = "https://stll.app/terms/";',
      'export const c = "HTTPS://WWW.STLL.APP/docs/";',
      `export const d = \`see https://stll.app) for \${topic}\`;`,
      'export const e = "http://stll.app?x=1";',
      'export const F = () => <a href="https://stll.app#top">stella</a>;',
      "export const g = `https://\\u0073tll.app/terms/`;",
    ].join("\n");
    expect(await lint(source, "apps/web/src/a.tsx")).toEqual([
      1, 2, 3, 4, 5, 6, 7,
    ]);
  });

  test("accepts other hosts, mail addresses and composed owner values", async () => {
    const source = [
      'export const a = "https://my.stll.app";',
      'export const b = "https://api.stll.app/mcp";',
      'export const c = "https://stll.app.example.org/";',
      'export const d = "https://stll.apps.example/";',
      'export const e = "mailto:hello@stll.app";',
      `export const f = \`\${PUBLIC_SITE_ORIGIN}/terms/\`;`,
      'export const g = "stll.app";',
    ].join("\n");
    expect(await lint(source)).toEqual([]);
  });

  test("admits the owner module only", async () => {
    const source = 'export const PUBLIC_SITE_ORIGIN = "https://stll.app";';
    expect(
      await lint(source, "packages/api-contract/src/public-site.ts"),
    ).toEqual([]);
    expect(
      await lint(source, "packages/api-contract/src/public-site-copy.ts"),
    ).toEqual([1]);
  });
});

describe("no-raw-in-app-href", () => {
  const lint = async (source: string) =>
    await lintSingleRule("no-raw-in-app-href", source, {
      plugin: PLUGIN,
      sourcePath: "apps/web/src/a.tsx",
    });

  test("rejects an anchor whose href is an in-app absolute path", async () => {
    const source = [
      'export const A = () => <a href="/settings">x</a>;',
      'export const B = () => <a href={"/workspaces"}>x</a>;',
      `export const C = () => <a href={\`/workspaces/\${id}\`}>x</a>;`,
      'export const D = () => <a href="https://example.org" href="/x">x</a>;',
      "export const E = () => <a href={`\\u002fsettings`}>x</a>;",
    ].join("\n");
    expect(await lint(source)).toEqual([1, 2, 3, 4, 5]);
  });

  test("accepts typed links, other origins, fragments and dynamic values", async () => {
    const source = [
      'export const A = () => <Link to="/settings">x</Link>;',
      'export const B = () => <a href="https://example.org/x">x</a>;',
      'export const C = () => <a href="#top">x</a>;',
      'export const D = () => <a href="//cdn.example/x">x</a>;',
      'export const E = () => <a href="/\\\\example.org">x</a>;',
      "export const F = () => <a href={href}>x</a>;",
      `export const G = () => <a href={\`\${origin}/x\`}>x</a>;`,
      'export const H = () => <a href="mailto:a@example.org">x</a>;',
      'export const I = () => <Navigation.a href="/settings">x</Navigation.a>;',
    ].join("\n");
    expect(await lint(source)).toEqual([]);
  });
});
