// What no browser journey can cover, decided from the sources. Nothing is
// listed here: a surface that stops matching its rule needs a journey again.
//
// - A page that only sends its visitor on (`webRedirects`). The table test
//   `apps/web/src/routes/-redirect-routes.dom.test.tsx` opens each one.
// - A resource none of whose writes the web app calls, once each of its writes
//   has a registered server workflow test.
// - A queue whose worker sends to phones, once a test registered with
//   `testPhoneDelivery` follows a write to the message the phone receives.
// - A queue whose job waits longer than a journey may, once a test registered
//   with `testDelayedJob` looks before and after the wait.
// - A page the build of the journeys does not serve: the older tools pages,
//   while that build has the public Knowledge pages on.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { regExpEscape } from "@stll/text-normalize";

import { QUEUE_AUTHORITY } from "../apps/api/src/lib/member-run-queues";
import { webRedirects, webScreens } from "../apps/web/e2e/core/screens";
import {
  type CallExpression,
  type Node,
  parseSource,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree";
import { capabilityRoutes, resourceOf } from "./capability-document";
import { inspectWebWrites } from "./web-write-coverage";
import { webWriteSources } from "./web-write-sources";
import { registeredWorkflow, workflowTest } from "./workflow-registration";

const ROOT = path.resolve(import.meta.dir, "..");
const PHONE_GATEWAY = "@/api/lib/push/apns-client";
const PHONE_TESTS = {
  folder: "apps/api/src/tests/phone-deliveries",
  helper: "@/api/tests/helpers/phone-delivery",
  register: "testPhoneDelivery",
};
const DELAYED_TESTS = {
  folder: "apps/api/src/tests/delayed-jobs",
  helper: "@/api/tests/helpers/delayed-job",
  register: "testDelayedJob",
};
/** The longest limit a core journey sets itself. */
const JOURNEY_LIMIT_MS = 300_000;
const JOURNEYS = ".github/workflows/core-journeys.yml";
const ROUTES = "apps/web/src/routes/";
/** The switch that moves the tools pages, and the guard of their old address. */
const PUBLIC_KNOWLEDGE = "VITE_PUBLIC_KNOWLEDGE_ENABLED";
const OLD_TOOLS_GUARD = "legacyToolsRoutesServed";
/** The scan follows writes only, so a write served by GET is looked up by name. */
const READ_METHOD = "GET";
/** Generated tables name every route the API serves; they call none. */
const GENERATED = ".gen.ts";
/** The scan's method of a client value that escaped before one was chosen. */
const ANY_METHOD = "ANY";

const read = (file: string) => {
  const absolute = path.join(ROOT, file);
  return existsSync(absolute) ? readFileSync(absolute, "utf-8") : undefined;
};

const partsOf = (route: string) => {
  const [method = "", address = ""] = route.split(" ");
  return { method, segments: address.split("/") };
};

/**
 * Whether a call the scan found may reach `route`. A parameter on either side
 * takes any segment, and `*` stands for what the scan could not read.
 */
export const mayReach = (call: string, route: string) => {
  const called = partsOf(call);
  const served = partsOf(route);
  if (called.method !== ANY_METHOD && called.method !== served.method) {
    return false;
  }
  const open = called.segments.at(-1) === "*";
  const known = open ? called.segments.slice(0, -1) : called.segments;
  return (
    (open
      ? known.length <= served.segments.length
      : known.length === served.segments.length) &&
    known.every((segment, index) => {
      const other = served.segments[index] ?? "";
      return (
        segment === other ||
        segment === "*" ||
        segment.startsWith(":") ||
        other.startsWith(":")
      );
    })
  );
};

/** The route written out as an address, for a request made without the client. */
const writtenOut = (route: string) => {
  const address = partsOf(route)
    .segments.filter((segment) => segment !== "" && segment !== "v1")
    .map((segment) =>
      segment.startsWith(":")
        ? String.raw`(?:\$\{[^}]*\}|[^/"'\x60?\s]+)`
        : regExpEscape(segment),
    )
    .join("/");
  return new RegExp(
    String.raw`(?:["'\x60}]|/v1)/${address}(?:["'\x60?]|\$\{)`,
    "u",
  );
};

/** Whether a source names the last fixed part of the route anywhere. */
const named = (route: string, text: string) => {
  const last = partsOf(route).segments.findLast(
    (segment) => segment !== "" && !segment.startsWith(":"),
  );
  return last === undefined || text.includes(last);
};

type UncalledOptions = {
  catalog: string;
  /** The routes the web app calls, as `inspectWebWrites` names them. */
  calls: ReadonlySet<string>;
  sources: readonly { text: string }[];
};

/** The write capabilities the web app never calls. */
export const uncalledWrites = ({ catalog, calls, sources }: UncalledOptions) =>
  new Set(
    [...capabilityRoutes(catalog)]
      .filter(
        ([, routes]) =>
          routes.length > 0 &&
          routes.every((route) =>
            partsOf(route).method === READ_METHOD
              ? !sources.some(({ text }) => named(route, text))
              : ![...calls].some((call) => mayReach(call, route)) &&
                !sources.some(({ text }) => writtenOut(route).test(text)),
          ),
      )
      .map(([id]) => id),
  );

/** What the web app calls, and the writes that leaves uncalled. */
export const webUncalledWrites = (catalog: string) => {
  const files = webWriteSources();
  return uncalledWrites({
    catalog,
    calls: new Set(
      inspectWebWrites({ ...files, routes: [] })
        .filter(({ client }) => client === "api")
        .map(({ route }) => route),
    ),
    sources: files.sources.filter(({ file }) => !file.endsWith(GENERATED)),
  });
};

/** Whether the write has a server workflow test the evidence check accepts. */
const hasWorkflowTest = (id: string) =>
  [workflowTest(id), workflowTest(id, true)].some((file) => {
    const source = read(file);
    return source !== undefined && registeredWorkflow(id, file, source);
  });

/** The resources whose every write is uncalled and tested on the server. */
export const serverOnlyResources = ({
  catalog,
  uncalled,
  tested = hasWorkflowTest,
}: {
  catalog: string;
  uncalled: ReadonlySet<string>;
  tested?: (id: string) => boolean;
}) =>
  [...Map.groupBy(capabilityRoutes(catalog).keys(), resourceOf)]
    .filter(([, ids]) => ids.every((id) => uncalled.has(id) && tested(id)))
    .map(([resource]) => resource);

type QueueTestKind = typeof PHONE_TESTS;

type QueueTest = {
  file: string;
  source: string;
  queue: string;
  /** The module of the worker that drains the queue, as the API imports it. */
  worker: string;
  kind: QueueTestKind;
};

/**
 * The single registration a queue test holds: its arguments and where each
 * name in it is imported from. Undefined unless it names the queue and starts
 * the queue's own worker.
 */
const queueRegistration = ({
  file,
  source,
  queue,
  worker,
  kind: { helper, register },
}: QueueTest) => {
  const { program } = parseSource(file, source);
  const imported = new Map<string, string>();
  const registrations: CallExpression[] = [];
  for (const node of program.body) {
    if (node.type === "ImportDeclaration") {
      for (const specifier of node.specifiers) {
        if (node.importKind !== "type") {
          imported.set(specifier.local.name, node.source.value);
        }
      }
    } else if (
      node.type === "ExpressionStatement" &&
      node.expression.type === "CallExpression"
    ) {
      registrations.push(node.expression);
    } else if (node.type !== "VariableDeclaration") {
      return undefined;
    }
  }
  const [call] = registrations;
  if (
    call === undefined ||
    registrations.length !== 1 ||
    call.callee.type !== "Identifier" ||
    call.callee.name !== register ||
    imported.get(register) !== helper
  ) {
    return undefined;
  }
  const [name, , starter, scenario, extra] = call.arguments;
  if (
    name?.type !== "Literal" ||
    name.value !== queue ||
    starter?.type !== "Identifier" ||
    imported.get(starter.name) !== worker ||
    scenario?.type !== "ArrowFunctionExpression"
  ) {
    return undefined;
  }
  const outcome = scenario.params.at(0);
  const awaited: CallExpression[] = [];
  walk(scenario.body, (node) => {
    if (
      node.type === "AwaitExpression" &&
      node.argument.type === "CallExpression" &&
      node.argument.callee.type === "Identifier" &&
      outcome?.type === "Identifier" &&
      node.argument.callee.name === outcome.name
    ) {
      awaited.push(node.argument);
    }
  });
  return { awaited, extra, imported };
};

/**
 * Whether the file registers the delivery of `queue`: one call, on the worker
 * the queue is drained by, whose scenario awaits what the phone was sent.
 */
export const registeredPhoneDelivery = (test: Omit<QueueTest, "kind">) =>
  (queueRegistration({ ...test, kind: PHONE_TESTS })?.awaited.length ?? 0) > 0;

type ConstantOptions = {
  module: string;
  name: string;
  load?: (file: string) => string | undefined;
};

/** The number an API module exports as `name`: literals, products and names. */
export const exportedNumber = ({
  module,
  name,
  load = read,
}: ConstantOptions): number | undefined => {
  const file = `${module.replace("@/api/", "apps/api/src/")}.ts`;
  const source = load(file);
  if (source === undefined) {
    return undefined;
  }
  const { program } = parseSource(file, source);
  const valueOf = (node: Node): number | undefined => {
    if (node.type === "Literal") {
      return typeof node.value === "number" ? node.value : undefined;
    }
    if (node.type === "BinaryExpression" && node.operator === "*") {
      const left = valueOf(node.left);
      const right = valueOf(node.right);
      return left === undefined || right === undefined
        ? undefined
        : left * right;
    }
    return node.type === "Identifier" ? numberOf(node.name) : undefined;
  };
  const numberOf = (wanted: string): number | undefined => {
    for (const statement of program.body) {
      if (statement.type === "ImportDeclaration") {
        const found = statement.specifiers.some(
          (specifier) =>
            specifier.type === "ImportSpecifier" &&
            specifier.local.name === wanted &&
            specifier.imported.type === "Identifier" &&
            specifier.imported.name === wanted,
        );
        if (found) {
          return exportedNumber({
            module: statement.source.value,
            name: wanted,
            load,
          });
        }
        continue;
      }
      const declaration =
        statement.type === "ExportNamedDeclaration"
          ? statement.declaration
          : statement;
      if (declaration?.type !== "VariableDeclaration") {
        continue;
      }
      const init = declaration.declarations.find(
        ({ id }) => id.type === "Identifier" && id.name === wanted,
      )?.init;
      if (init) {
        return valueOf(init);
      }
    }
    return undefined;
  };
  return numberOf(name);
};

/**
 * Whether the file registers the late job of `queue`: its scenario looks
 * before and after the wait, and the wait, which the queue's own module
 * states, is longer than a journey may take.
 */
export const registeredDelayedJob = ({
  load,
  ...test
}: Omit<QueueTest, "kind"> & Pick<ConstantOptions, "load">) => {
  const registration = queueRegistration({ ...test, kind: DELAYED_TESTS });
  if (
    registration?.extra?.type !== "Identifier" ||
    registration.imported.get(registration.extra.name) !== test.worker
  ) {
    return false;
  }
  const moments = new Set(
    registration.awaited.map((call) => {
      const [moment] = call.arguments;
      return moment?.type === "Literal" ? moment.value : undefined;
    }),
  );
  const wait = exportedNumber({
    module: test.worker,
    name: registration.extra.name,
    ...(load === undefined ? {} : { load }),
  });
  return (
    moments.has("before") &&
    moments.has("after") &&
    wait !== undefined &&
    wait > JOURNEY_LIMIT_MS
  );
};

/** The queues a server test follows to an outcome no journey can see. */
const testedQueues = () =>
  Object.entries(QUEUE_AUTHORITY)
    .filter(([queue, { worker: workerFile }]) => {
      const worker = workerFile
        .replace("apps/api/src/", "@/api/")
        .replace(/\.ts$/u, "");
      const testOf = ({ folder }: QueueTestKind) => {
        const file = `${folder}/${queue}.postgres.test.ts`;
        const source = read(file);
        return source === undefined
          ? undefined
          : { file, source, queue, worker };
      };
      const phone = testOf(PHONE_TESTS);
      const delayed = testOf(DELAYED_TESTS);
      return (
        (phone !== undefined &&
          read(workerFile)?.includes(`from "${PHONE_GATEWAY}"`) === true &&
          registeredPhoneDelivery(phone)) ||
        (delayed !== undefined && registeredDelayedJob(delayed))
      );
    })
    .map(([queue]) => queue);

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

export const journeyFreeSurfaces = (catalog: string) => [
  ...[...webRedirects().keys()].map((screen) => `screen:${screen}`),
  ...serverOnlyResources({
    catalog,
    uncalled: webUncalledWrites(catalog),
  }).map((resource) => `write:${resource}`),
  ...testedQueues().map((queue) => `queue:${queue}`),
  ...unservedScreens().map((screen) => `screen:${screen}`),
];
