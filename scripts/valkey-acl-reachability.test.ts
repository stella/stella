// Each Valkey identity's grants against the code its processes load: every
// registry entry a process's import closure uses is granted to its identity,
// and every entry granted to an identity is used somewhere in that closure.
import { panic } from "better-result";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import { repoRelativePath } from "@stll/portable-path";
import { channelAclGrants, VALKEY_CHANNELS } from "@stll/redis-config/channels";
import * as keyOwner from "@stll/redis-config/keys";
import {
  VALKEY_IDENTITIES,
  type ValkeyAclGrant,
  type ValkeyIdentity,
  type ValkeyRegistryEntry,
} from "@stll/redis-config/valkey-identity";

import { BULLMQ_QUEUE_HOSTS } from "../apps/api/src/bullmq-queue-hosts.ts";
import { bullMqQueueAclGrants } from "../apps/api/src/bullmq-queue-identities.ts";
import { buildImportGraph } from "./api-test-impact.ts";
import { GENERATORS, matchesGeneratedGlob } from "./generated-files.ts";

const ROOT = path.join(import.meta.dirname, "..");

/**
 * The modules each identity's processes start from. The API, worker and
 * collaboration entrypoints are the bundles apps/api/Dockerfile builds and
 * the infrastructure runs, including the operator scripts that run as
 * one-off tasks on the API task definition; the plane worker lives in its
 * own repository and loads only the gate module it vendors.
 */
const IDENTITY_ENTRYPOINTS = {
  api: [
    "apps/api/src/server.ts",
    "apps/api/scripts/classify-citations.ts",
    "apps/api/src/scripts/eu-completion-tick.ts",
    "apps/api/src/scripts/file-derivative-worker.ts",
    "apps/api/src/scripts/redact-case-law-decision.ts",
    "apps/api/src/scripts/replay-case-law-source.ts",
    "apps/api/src/scripts/replay-tick.ts",
    "apps/api/src/scripts/review-account.ts",
  ],
  collaboration: ["apps/collab/src/index.ts"],
  "document-processing": ["apps/api/src/scripts/document-processing-worker.ts"],
  "plane-worker": ["apps/api/src/lib/rate-limit/publisher-request-gate.ts"],
} as const satisfies Record<ValkeyIdentity, readonly string[]>;

const BUNDLED_IDENTITIES = [
  "api",
  "collaboration",
  "document-processing",
] as const satisfies readonly ValkeyIdentity[];

/**
 * The other modules apps/api/Dockerfile bundles: operator scripts and the
 * worker threads the API and worker processes start. None of them may load a
 * Valkey client, so a script that starts using one must name its identity
 * above before the image ships it.
 */
const NO_VALKEY_ENTRYPOINTS = [
  "apps/api/scripts/replay-provider-events.ts",
  "apps/api/scripts/seed-usage-policies.ts",
  "apps/api/src/db/migrate.ts",
  "apps/api/src/lib/billing/invoice-pdf/typst/worker.ts",
  "apps/api/src/lib/files/office-evidence-worker.ts",
  "apps/api/src/lib/files/pdf-worker.ts",
  "apps/api/src/lib/lists/sanctions/sanctions-matcher-worker.ts",
  "apps/api/src/lib/ocr-local/ocr-local-worker.ts",
  "apps/api/src/lib/ocr-searchable-pdf-worker.ts",
  "apps/api/src/lib/recording-transcription/recording-reader-worker.ts",
  "apps/api/src/lib/search/extraction-worker.ts",
  "apps/api/src/scripts/apply-reviewed-citation-labels.ts",
  "apps/api/src/scripts/backfill-case-law-slugs.ts",
  "apps/api/src/scripts/better-auth-17-backfill.ts",
  "apps/api/src/scripts/better-auth-microsoft-identity-map.ts",
  "apps/api/src/scripts/better-auth-migration-audit.ts",
  "apps/api/src/scripts/better-auth-sign-in-replay.ts",
  "apps/api/src/scripts/case-law-raw-layout.ts",
  "apps/api/src/scripts/complete-sk-us-raw.ts",
  "apps/api/src/scripts/corpus-generation.ts",
  "apps/api/src/scripts/corpus-snippet-compare.ts",
  "apps/api/src/scripts/database-census.ts",
  "apps/api/src/scripts/decision-analysis-candidates.ts",
  "apps/api/src/scripts/decision-analysis-input.ts",
  "apps/api/src/scripts/decision-analysis-save.ts",
  "apps/api/src/scripts/drain-pending-online-units.ts",
  "apps/api/src/scripts/eu-completion-control.ts",
  "apps/api/src/scripts/image-smoke-model-ingress.ts",
  "apps/api/src/scripts/image-smoke.ts",
  "apps/api/src/scripts/import-cz-us-roster.ts",
  "apps/api/src/scripts/partner-oauth-client.ts",
  "apps/api/src/scripts/plan-decision-body-restoration.ts",
  "apps/api/src/scripts/repair-court-identity.ts",
  "apps/api/src/scripts/repair-cz-ns-court.ts",
  "apps/api/src/scripts/repair-publisher-absent-text.ts",
] as const;

// Packages that open a Valkey connection; Bun's own client is matched apart.
const VALKEY_CLIENT_PACKAGES = new Set([
  "@hocuspocus/extension-redis",
  "bullmq",
  "ioredis",
]);
const BUN_VALKEY_CLIENT =
  /\bimport\s*\{[^}]*\b(?:RedisClient|redis)\b[^}]*\}\s*from\s*"bun"|\bBun\.redis\b/u;

// The registries themselves spell every entry; only their users count.
const REGISTRY_MODULES = new Set([
  "apps/api/src/bullmq-queue-hosts.ts",
  "apps/api/src/bullmq-queue-identities.ts",
  "packages/redis-config/src/channels.ts",
  "packages/redis-config/src/keys.ts",
]);

/**
 * Modules that open a queue whose name arrives at run time. Each named queue
 * is reached through its producer or its worker host instead.
 */
const DYNAMIC_QUEUE_MODULES = {
  "apps/api/src/lib/bullmq-queue.ts":
    "The queue factories; every caller names its queue.",
  "apps/api/src/lib/queue/document-run-queue.ts":
    "The document-run queue factory; each run queue module names its queue.",
  "apps/api/src/lib/scheduler/bullmq.ts":
    "Dispatches scheduled jobs onto the queues their schedules name.",
  "apps/api/src/lib/workflow-queue.ts":
    "Opens the workflow queues by the class the queue topology names.",
} as const satisfies Record<string, string>;

const FAMILY_BUILDERS = {
  "case-law-publisher-pacing": "publisherGateKeys",
  "collab-room-authority": "collabRoomAuthorityLeaseKey",
} as const satisfies Record<
  keyof typeof keyOwner.FIXED_LAYOUT_KEY_FAMILIES,
  string
>;

type ChannelId = keyof typeof VALKEY_CHANNELS;
type LibraryChannel = {
  [Id in ChannelId]: (typeof VALKEY_CHANNELS)[Id]["layout"] extends "library"
    ? Id
    : never;
}[ChannelId];

const usesHocuspocusRedis = (code: string) =>
  code.includes('from "@hocuspocus/extension-redis"') &&
  /\bFOLIO_COLLAB_REDIS_SCOPE\b/u.test(code);

// Channels a dependency builds from options a module passes it.
const LIBRARY_CHANNEL_USERS = {
  "collab-room": usesHocuspocusRedis,
  "collab-reply": usesHocuspocusRedis,
} as const satisfies Record<LibraryChannel, (code: string) => boolean>;

// Keeps the element type, so registry entries stay registry entries.
const sortedSet = <Value extends string>(values: Iterable<Value>): Value[] =>
  [...new Set(values)].toSorted(compareCodeUnit);

const escape = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
// A string literal as the transpiler prints it, and as a pattern.
const quoted = (text: string) => `"${text}"`;
const quotedPattern = (text: string) => `"${escape(text)}"`;

// Key owner exports spelling a scope, e.g. the collaboration prefix.
const scopeConstants = (scope: string): string[] =>
  Object.entries(keyOwner)
    .filter(([, value]) => value === scope)
    .map(([name]) => name);

const queueFactoryCall = /\b(createLazyBullMqQueue|new Queue)\(/gu;

const QUOTES = new Set(['"', "'", "`"]);

/** The source between a call's parentheses; `start` follows its `(`. */
const callArguments = (code: string, start: number): string => {
  let depth = 1;
  let quote: string | undefined;
  let escaped = false;
  for (let index = start; index < code.length; index += 1) {
    const char = code.charAt(index);
    if (quote !== undefined) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (QUOTES.has(char)) {
      quote = char;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        return code.slice(start, index);
      }
    }
  }
  return panic(`Unbalanced call arguments at ${start}`);
};

/**
 * The expression a factory call names its queue with: the `name` option of
 * `createLazyBullMqQueue`, the first argument of `new Queue`.
 */
const queueNameExpression = (factory: string, args: string): string => {
  if (factory === "new Queue") {
    return /^\s*([^,]+?)\s*(?:,|$)/u.exec(args)?.[1] ?? "";
  }
  const option = /[{,]\s*name\b(?:\s*:\s*([^,}]+?))?\s*[,}]/u.exec(args);
  // A shorthand `name` property passes the variable `name`.
  return option === null ? "" : (option[1] ?? "name");
};

/** A registered queue an expression spells, directly or by a module const. */
const literalQueue = (code: string, expression: string) => {
  const literal =
    /^"([^"]+)"$/u.exec(expression)?.[1] ??
    (/^[A-Za-z_$][\w$]*$/u.test(expression)
      ? new RegExp(
          String.raw`\b(?:const|let|var)\s+${escape(expression)}\s*=\s*"([^"]+)"`,
          "u",
        ).exec(code)?.[1]
      : undefined);
  return literal !== undefined && Object.hasOwn(BULLMQ_QUEUE_HOSTS, literal)
    ? literal
    : undefined;
};

/**
 * The queues a module's factory calls name, call by call: a call whose name
 * is not a registered literal makes the module dynamic, whatever its other
 * calls name.
 */
const queueFactoryUse = (code: string) => {
  const calls = [...code.matchAll(queueFactoryCall)].map((match) =>
    literalQueue(
      code,
      queueNameExpression(
        match[1] ?? "",
        callArguments(code, match.index + match[0].length),
      ),
    ),
  );
  return {
    named: sortedSet(calls.filter((queue) => queue !== undefined)),
    dynamic: calls.includes(undefined),
  };
};
const keyBuilderCall = /\b(?:coordinationKey|unboundedCoordinationKey)\(/u;
const workerHostCall = /\bcreateBullMqWorkerHost\(\s*"([^"]+)"/gu;

type ModuleUse = { entries: Set<ValkeyRegistryEntry>; dynamicQueue: boolean };

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

/**
 * The registry entries a module uses: a key scope its key builder calls name,
 * a fixed-layout family whose builder it calls, a channel it builds or hands
 * a library, a queue it opens by name or a worker host it starts.
 */
const moduleUse = (file: string): ModuleUse => {
  const entries = new Set<ValkeyRegistryEntry>();
  if (REGISTRY_MODULES.has(file) || !/\.[cm]?tsx?$/u.test(file)) {
    return { entries, dynamicQueue: false };
  }
  const source = readFileSync(path.join(ROOT, file), "utf-8");
  const code = (
    file.endsWith("x") ? transpilers.tsx : transpilers.ts
  ).transformSync(source.replace(/^#![^\n]*/u, ""));
  const buildsKeys = keyBuilderCall.test(code);
  for (const scope of Object.keys(keyOwner.COORDINATION_SCOPES)) {
    const named =
      (buildsKeys && code.includes(quoted(scope))) ||
      new RegExp(`\\bscope:\\s*${quotedPattern(scope)}`, "u").test(code) ||
      scopeConstants(scope).some((name) =>
        new RegExp(`\\b${name}\\b`, "u").test(code),
      );
    if (named) {
      entries.add(`key-scope:${scope}`);
    }
  }
  for (const [family, builder] of Object.entries(FAMILY_BUILDERS)) {
    if (new RegExp(`\\b${builder}\\(`, "u").test(code)) {
      entries.add(`key-family:${family}`);
    }
  }
  for (const [id, entry] of Object.entries(VALKEY_CHANNELS)) {
    const used =
      entry.layout === "library"
        ? Object.entries(LIBRARY_CHANNEL_USERS).some(
            ([library, uses]) => library === id && uses(code),
          )
        : new RegExp(
            `\\b(?:valkeyChannel|memberChannel)\\(\\s*${quotedPattern(id)}`,
            "u",
          ).test(code);
    if (used) {
      entries.add(`channel:${id}`);
    }
  }
  const queues = queueFactoryUse(code);
  for (const queue of queues.named) {
    entries.add(`queue:${queue}`);
  }
  for (const [, host] of code.matchAll(workerHostCall)) {
    for (const [queue, queueHost] of Object.entries(BULLMQ_QUEUE_HOSTS)) {
      if (queueHost === host) {
        entries.add(`queue:${queue}`);
      }
    }
  }
  return { entries, dynamicQueue: queues.dynamic };
};

const grants: readonly ValkeyAclGrant[] = [
  ...keyOwner.keyAclGrants(),
  ...channelAclGrants(),
  ...bullMqQueueAclGrants(),
];

const grantedEntries = (identity: ValkeyIdentity) =>
  [
    ...new Set(
      grants
        .filter(({ identities }) => identities.includes(identity))
        .map(({ entry }) => entry),
    ),
  ].toSorted(compareCodeUnit);

const identities = Object.keys(VALKEY_IDENTITIES).filter(
  (identity): identity is ValkeyIdentity =>
    Object.hasOwn(IDENTITY_ENTRYPOINTS, identity),
);

const DERIVED_OUTPUTS = GENERATORS.filter(
  ({ outputKind }) => outputKind === "derived",
).flatMap(({ outputs }) => outputs);

const isDerivedOutput = (target: string) =>
  DERIVED_OUTPUTS.some((glob) =>
    [".ts", ".tsx", ".js", ".json", ""].some((extension) =>
      matchesGeneratedGlob(glob, `${target}${extension}`),
    ),
  );

const API_ALIAS = "@/api/";

/** The imports of a module that resolve to no file, repo-relative. */
const unresolvedSpecifiers = (file: string): string[] => {
  const absolute = path.join(ROOT, file);
  return transpilers.ts
    .scanImports(readFileSync(absolute, "utf-8"))
    .map(({ path: specifier }) => specifier)
    .filter((specifier) => {
      try {
        Bun.resolveSync(specifier, path.dirname(absolute));
        return false;
      } catch {
        return true;
      }
    })
    .map((specifier) => {
      if (specifier.startsWith(".")) {
        return repoRelativePath(
          ROOT,
          path.resolve(path.dirname(absolute), specifier),
        );
      }
      // The API's path alias.
      return specifier.startsWith(API_ALIAS)
        ? `apps/api/src/${specifier.slice(API_ALIAS.length)}`
        : specifier;
    });
};

/** The source modules each `bun build` in a Dockerfile bundles. */
const dockerfileBundleEntrypoints = (dockerfile: string): string[] =>
  sortedSet(
    dockerfile
      .replaceAll(/\\\n/gu, " ")
      .split(/\n|&&/u)
      .map((command) => command.trim().replace(/^RUN\s+/u, ""))
      .filter((command) => command.startsWith("bun build "))
      .flatMap((command) =>
        command
          .split(/\s+/u)
          .filter((word) => /^(?:apps|packages)\/\S+\.tsx?$/u.test(word)),
      ),
  );

/** Whether a module imports a Valkey client. */
const loadsValkeyClient = (file: string): boolean => {
  if (!/\.[cm]?tsx?$/u.test(file)) {
    return false;
  }
  const source = readFileSync(path.join(ROOT, file), "utf-8").replace(
    /^#![^\n]*/u,
    "",
  );
  const transpiler = file.endsWith("x") ? transpilers.tsx : transpilers.ts;
  return (
    transpiler
      .scanImports(source)
      .some(({ path: specifier }) => VALKEY_CLIENT_PACKAGES.has(specifier)) ||
    BUN_VALKEY_CLIENT.test(transpiler.transformSync(source))
  );
};

const analysis = (() => {
  const graph = buildImportGraph(ROOT, [
    ...Object.values(IDENTITY_ENTRYPOINTS).flat(),
    ...NO_VALKEY_ENTRYPOINTS,
  ]);
  const uses = new Map<string, ModuleUse>();
  const moduleUseOf = (file: string) => {
    let use = uses.get(file);
    if (use === undefined) {
      use = moduleUse(file);
      uses.set(file, use);
    }
    return use;
  };
  const reached = new Map<ValkeyIdentity, Map<ValkeyRegistryEntry, string>>();
  const dynamicQueueModules = new Set<string>();
  for (const identity of identities) {
    const byEntry = new Map<ValkeyRegistryEntry, string>();
    for (const start of IDENTITY_ENTRYPOINTS[identity]) {
      for (const file of [...graph.closure(start)].toSorted(compareCodeUnit)) {
        const use = moduleUseOf(file);
        if (use.dynamicQueue) {
          dynamicQueueModules.add(file);
        }
        for (const entry of use.entries) {
          if (!byEntry.has(entry)) {
            byEntry.set(entry, file);
          }
        }
      }
    }
    reached.set(identity, byEntry);
  }
  const clientLoads = new Map<string, boolean>();
  const valkeyUsesWithoutIdentity = NO_VALKEY_ENTRYPOINTS.flatMap((start) =>
    [...graph.closure(start)].toSorted(compareCodeUnit).flatMap((file) => {
      const use = moduleUseOf(file);
      let loadsClient = clientLoads.get(file);
      if (loadsClient === undefined) {
        loadsClient = loadsValkeyClient(file);
        clientLoads.set(file, loadsClient);
      }
      return [
        ...use.entries,
        ...(use.dynamicQueue ? ["a run-time queue"] : []),
        ...(loadsClient ? ["a Valkey client"] : []),
      ].map((found) => `${start} -> ${file}: ${found}`);
    }),
  );
  return {
    failed: graph.failed,
    reached,
    dynamicQueueModules,
    valkeyUsesWithoutIdentity,
  };
})();

test("each process's entrypoints are the ones its image builds", () => {
  const dockerfile = readFileSync(
    path.join(ROOT, "apps/api/Dockerfile"),
    "utf-8",
  );
  // Every bundle is either a process with a Valkey identity or one that
  // loads no Valkey client.
  expect(dockerfileBundleEntrypoints(dockerfile)).toEqual(
    sortedSet([
      ...BUNDLED_IDENTITIES.flatMap(
        (identity) => IDENTITY_ENTRYPOINTS[identity],
      ),
      ...NO_VALKEY_ENTRYPOINTS,
    ]),
  );
  // A checkout without generated sources cannot resolve their imports; any
  // other unresolved import would hide part of a closure.
  expect(
    sortedSet(analysis.failed).flatMap((file) =>
      unresolvedSpecifiers(file)
        .filter((target) => !isDerivedOutput(target))
        .map((target) => `${file} -> ${target}`),
    ),
  ).toEqual([]);
});

test("bundles without a Valkey identity load no Valkey client", () => {
  expect(analysis.valkeyUsesWithoutIdentity).toEqual([]);
});

test("each queue factory call is classified on its own", () => {
  const queue =
    Object.keys(BULLMQ_QUEUE_HOSTS).at(0) ?? panic("No registered queue");
  const classify = (source: string) =>
    queueFactoryUse(transpilers.ts.transformSync(source));
  const named = `const QUEUE_NAME = "${queue}";
export const named = createLazyBullMqQueue({ name: QUEUE_NAME });`;
  expect(classify(named)).toEqual({ named: [queue], dynamic: false });
  expect(
    classify(`${named}
export const opened = (name: string) => createLazyBullMqQueue({ name });`),
  ).toEqual({ named: [queue], dynamic: true });
  expect(
    classify(`${named}
export const opened = (queueName: string) => new Queue(queueName, {});`),
  ).toEqual({ named: [queue], dynamic: true });
});

test("modules that open a queue by a run-time name are the declared ones", () => {
  expect(sortedSet(analysis.dynamicQueueModules)).toEqual(
    sortedSet(Object.keys(DYNAMIC_QUEUE_MODULES)),
  );
});

test.each(identities)(
  "%s is granted exactly the registry entries its code uses",
  (identity) => {
    const reached =
      analysis.reached.get(identity) ?? panic(`No closure for ${identity}`);
    const granted = grantedEntries(identity);
    const used = sortedSet(reached.keys());
    expect({
      identity,
      usedButNotGranted: used
        .filter((entry) => !granted.includes(entry))
        .map((entry) => `${entry} (${reached.get(entry) ?? ""})`),
      grantedButUnused: granted.filter((entry) => !reached.has(entry)),
    }).toEqual({ identity, usedButNotGranted: [], grantedButUnused: [] });
  },
);
