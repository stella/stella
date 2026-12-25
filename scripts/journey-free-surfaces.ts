// What no browser journey can cover, decided from the sources. Nothing is
// listed here: a surface that stops matching its rule needs a journey again.
//
// - A page that only sends its visitor on (`webRedirects`). The table test
//   `apps/web/src/routes/-redirect-routes.dom.test.tsx` opens each one.
// - A page the build of the journeys does not serve: the older tools pages,
//   while that build has the public Knowledge pages on.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { webRedirects, webScreens } from "../apps/web/e2e/core/screens";
import {
  type Node,
  parseSource,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree";

const ROOT = path.resolve(import.meta.dir, "..");
const JOURNEYS = ".github/workflows/core-journeys.yml";
const ROUTES = "apps/web/src/routes/";
/** The switch that moves the tools pages, and the guard of their old address. */
const PUBLIC_KNOWLEDGE = "VITE_PUBLIC_KNOWLEDGE_ENABLED";
const OLD_TOOLS_GUARD = "legacyToolsRoutesServed";

const read = (file: string) => {
  const absolute = path.join(ROOT, file);
  return existsSync(absolute) ? readFileSync(absolute, "utf-8") : undefined;
};

const switches = v.optional(v.record(v.string(), v.unknown()), {});
const journeyBuild = v.object({
  env: switches,
  jobs: v.record(
    v.string(),
    v.object({
      env: switches,
      steps: v.optional(
        v.array(v.object({ env: switches, run: v.optional(v.string(), "") })),
        [],
      ),
    }),
  ),
});
const WEB_BUILD = /--filter[= ]@stll\/web\s+build\b/u;

/**
 * Whether every build of the web app in the workflow runs with the switch on.
 * A step's own value wins over its job's, and that over the workflow's; a
 * command that names the switch may set it to anything.
 */
export const journeysBuiltWith = (name: string, workflow: string) => {
  const { env, jobs } = v.parse(journeyBuild, Bun.YAML.parse(workflow));
  const builds = Object.values(jobs).flatMap((job) =>
    job.steps
      .filter(({ run }) => WEB_BUILD.test(run))
      .map((step) => ({
        value: { ...env, ...job.env, ...step.env }[name],
        isNamed: job.steps.some(({ run }) => run.includes(name)),
      })),
  );
  return (
    builds.length > 0 &&
    builds.every(
      ({ value, isNamed }) => !isNamed && (value === "true" || value === true),
    )
  );
};

const endsUnfound = (node: Node | undefined) =>
  node?.type === "ThrowStatement" &&
  node.argument.type === "CallExpression" &&
  node.argument.callee.type === "Identifier" &&
  node.argument.callee.name === "notFound";

/** Whether the route answers "not found" to all while its guard says no. */
export const isGuardedBy = (guard: string, file: string, source: string) => {
  let guarded = false;
  walk(parseSource(file, source).program, (node) => {
    if (
      node.type !== "Property" ||
      staticPropertyName(node) !== "beforeLoad" ||
      node.value.type !== "ArrowFunctionExpression" ||
      node.value.body.type !== "BlockStatement"
    ) {
      return;
    }
    const [first] = node.value.body.body;
    guarded ||=
      first?.type === "IfStatement" &&
      first.test.type === "UnaryExpression" &&
      first.test.operator === "!" &&
      first.test.argument.type === "CallExpression" &&
      first.test.argument.callee.type === "Identifier" &&
      first.test.argument.callee.name === guard &&
      first.consequent.type === "BlockStatement" &&
      endsUnfound(first.consequent.body.at(0));
  });
  return guarded;
};

/** The tools pages' older addresses, which nobody is served beside the new. */
const unservedScreens = () => {
  if (!journeysBuiltWith(PUBLIC_KNOWLEDGE, read(JOURNEYS) ?? "")) {
    return [];
  }
  const guarded = [
    ...new Bun.Glob("**/route.tsx").scanSync({ cwd: path.join(ROOT, ROUTES) }),
  ]
    .filter((file) =>
      isGuardedBy(OLD_TOOLS_GUARD, file, read(`${ROUTES}${file}`) ?? ""),
    )
    .map((file) => `/${path.posix.dirname(file)}`);
  return [...webScreens()].filter((screen) =>
    guarded.some((area) => screen === area || screen.startsWith(`${area}/`)),
  );
};

export const journeyFreeSurfaces = () =>
  [...webRedirects().keys(), ...unservedScreens()].map(
    (screen) => `screen:${screen}`,
  );
