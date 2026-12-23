// Each Valkey identity's grants against the code its processes load: every
// registry entry a process's import closure uses is granted to its identity,
// and every entry granted to an identity is used somewhere in that closure.
import { panic } from "better-result";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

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
import { parseSource, walk } from "../packages/scripts/src/syntax-tree.ts";
import { buildImportGraph } from "./api-test-impact.ts";
import { GENERATORS, matchesGeneratedGlob } from "./generated-files.ts";
import { findPublisherGateScripts } from "./publisher-gate-scripts.ts";
import { identityCommands } from "./valkey-commands.ts";
import {
  IDENTITY_ENTRYPOINTS,
  VENDORED_ENTRYPOINTS,
} from "./valkey-identity-entrypoints.ts";

const ROOT = path.join(import.meta.dirname, "..");

/**
 * The module that owns the shared publisher gate. Loading it registers
 * nothing: each process calls the registration once, and the gate hook refuses
 * every publisher request until then.
 */
const PUBLISHER_GATE_INSTALLER =
  "apps/api/src/lib/rate-limit/publisher-request-gate.ts";

const PUBLISHER_GATE_REGISTRATION = "registerSharedPublisherGate";

/** Bundles that register from the module that starts their paced command. */
const PUBLISHER_GATE_REGISTRARS: ReadonlyMap<string, string> = new Map([
  [
    "apps/legal-atlas-runner/src/index.ts",
    "apps/legal-atlas-runner/src/runners/case-law-ingest.ts",
  ],
]);

// The hook module, and the calls that read the gate in force when they run:
// one that runs while a module loads precedes every registration.
const PUBLISHER_GATE_HOOK =
  "packages/case-law-ingestion-core/src/publisher-request-gate-hook.ts";
const PUBLISHER_GATE_BINDINGS = [
  "createPublisherGateSlot",
  "createPublisherSlot",
  "getPublisherRequestGate",
] as const;

/**
 * Bundles whose closure reaches the gate hook but that send no publisher
 * request, so they need not register the gate.
 */
const UNPACED_PUBLISHER_ENTRYPOINTS = {
  "apps/api/src/scripts/eu-completion-control.ts":
    "Changes completion control rows. It reaches the publisher page module only through the completion store, the reconciliation store and the ordered document hold, which imports the page's error classes.",
  "apps/api/src/scripts/load-bulk-case-law-part.ts":
    "Loads stored transform output into the corpus. It reaches the publisher page module only through the settled decision writer's pipeline and the ordered document hold, which imports the page's error classes.",
} as const satisfies Record<string, string>;

/**
 * Scripts whose own code names something that can read the gate, but that
 * need no registration of their own. One that sends a request all the same
 * stops before it: there is no default gate.
 */
const UNREGISTERED_GATE_SCRIPTS = {
  "apps/api/scripts/reparse-case-law-fixtures.ts":
    "Takes the parsers from the adapters and parses stored payloads.",
  "apps/api/scripts/update-structure-fidelity-baseline.ts":
    "Collects recorded fixtures through collectParserOutputs, which registers their gate.",
  "apps/api/src/handlers/case-law/ingestion/adapters/__fixtures__/pl-kio-memory-child.ts":
    "Takes the parser from the adapter and parses a synthetic document.",
  "apps/api/src/scripts/fold-pl-courts-reasons.ts":
    "Rewrites stored rows; its backfill is declared to send no publisher request.",
} as const satisfies Record<string, string>;

/**
 * Route handlers that send a publisher request. Only the API server runs
 * them, and it registers first; every other script that loads the route table
 * reads it as data.
 */
const SERVER_ONLY_GATE_MODULES = [
  "apps/api/src/handlers/case-law/decisions/dev-reparse.ts",
];

/** What the walk from a script to the gate cannot follow, and why it may stop there. */
const UNFOLLOWED_GATE_MODULES = {
  "apps/api/src/handlers/case-law/ingestion/adapters/eu-ecj.ts":
    "Registers its recovery reader while it loads; nothing calls the reader then.",
  "packages/start-runtime/src/local-module-loader.ts":
    "Loads the server build a web app names.",
  "scripts/check-grant-release-order.ts": "Loads the declared grant maps.",
  "scripts/check-migration-baseline.ts": "Loads a list of rule ids.",
  "scripts/check-migration-schema.ts": "Loads the schema declarations.",
  "scripts/check-oxlint-rule-coverage.ts": "Loads the lint plugins.",
  "scripts/check-published-exports.ts":
    "Loads the published packages' entries.",
  "scripts/codemod-icons.ts": "Loads the icon package.",
  "scripts/e2e-timing-reporters.ts": "Loads the browser-test configurations.",
  "scripts/generate-mobile-folio-fonts.ts": "Loads the font catalogue.",
  "scripts/generate-online-migration-entries.ts": "Loads migration entries.",
  "scripts/lambda/bootstrap.ts": "Loads the function's own bundle.",
  "scripts/pr-regeneration.ts": "Loads the generated-file registry.",
  "scripts/record-eu-provision-reference.ts": "Loads a recorded baseline.",
} as const satisfies Record<string, string>;

/** The gate that admits everything at once, for requests that are stubs. */
const UNPACED_PUBLISHER_GATE =
  "packages/case-law-ingestion-core/src/test-fixtures/unpaced-publisher-gate.ts";

/** Everything outside a test file that loads the unpaced gate, at any depth. */
const UNPACED_GATE_IMPORTERS = [
  // Parses recorded responses into the committed goldens.
  "apps/api/scripts/update-parser-goldens.ts",
  // The API's test preload.
  "apps/api/src/tests/publisher-gate-preload.ts",
];

/** Test files that name the unpaced gate, to build on it or put it back. */
const UNPACED_GATE_TESTS = [
  "apps/api/scripts/capture-parser-fixture.test.ts",
  "apps/api/src/handlers/case-law/decisions/dev-reparse.test.ts",
  "apps/api/src/handlers/case-law/ingestion/adapters/eu-ecj.smoke.test.ts",
  "apps/api/src/handlers/case-law/ingestion/adapters/publisher-request-gate.test.ts",
  "apps/api/src/tests/helpers/live-publisher-gate.test.ts",
  "packages/case-law-adapters/src/pl-tk-session.test.ts",
  "packages/case-law-adapters/src/publisher-page.property.test.ts",
  "packages/case-law-adapters/src/publisher-read-evidence.test.ts",
];

/** Everything outside a test file that can register a gate of its own. */
const GATE_REGISTRARS = [
  ...UNPACED_GATE_IMPORTERS,
  // The shared gate.
  PUBLISHER_GATE_INSTALLER,
  "apps/api/src/tests/helpers/live-publisher-gate.ts",
  // Answers every request with a recorded response.
  "scripts/parser-output-fixtures.ts",
];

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
  "apps/api/src/scripts/advance-provision-extraction-revision.ts",
  "apps/api/src/scripts/apply-reviewed-citation-labels.ts",
  "apps/api/src/scripts/backfill-case-law-slugs.ts",
  "apps/api/src/scripts/better-auth-17-backfill.ts",
  "apps/api/src/scripts/better-auth-microsoft-identity-map.ts",
  "apps/api/src/scripts/better-auth-migration-audit.ts",
  "apps/api/src/scripts/better-auth-sign-in-replay.ts",
  "apps/api/src/scripts/case-law-raw-layout.ts",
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
  "apps/api/src/scripts/link-source-twins.ts",
  "apps/api/src/scripts/link-superseded-index-decisions.ts",
  "apps/api/src/scripts/load-bulk-case-law-part.ts",
  "apps/api/src/scripts/partner-oauth-client.ts",
  "apps/api/src/scripts/plan-decision-body-restoration.ts",
  "apps/api/src/scripts/repair-court-identity.ts",
  "apps/api/src/scripts/repair-cz-ns-court.ts",
  "apps/api/src/scripts/repair-publisher-absent-text.ts",
] as const;

// Packages and scopes that open a Valkey connection, with their subpaths.
const VALKEY_CLIENT_PACKAGES = [
  "@hocuspocus/extension-redis",
  "@redis",
  "@valkey",
  "bullmq",
  "ioredis",
  "iovalkey",
  "redis",
] as const;
// Bun's own client, however a module reaches Bun: the global or any import of
// the "bun" module, whatever binding names it.
const BUN_CLIENT_NAMES = new Set(["RedisClient", "redis"]);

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

const SHELL_WORD = /"([^"]*)"|'([^']*)'|(\S+)/gu;
const ENTRY_SOURCE = /^(?:apps|packages)\/\S+\.[cm]?tsx?$/u;
const SOURCE_FILE = /\.[cm]?tsx?$/u;
const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=/u;
// `bun build` flags that take the next word as their value; any other flag
// written without `=` is a switch.
const BUILD_VALUE_FLAGS = new Set([
  "--asset",
  "--asset-naming",
  "--chunk-naming",
  "--define",
  "--entry-naming",
  "--external",
  "--format",
  "--outdir",
  "--outfile",
  "--public-path",
  "--root",
  "--target",
]);

/** The words of a `bun build` command that name its entries. */
const buildEntryWords = (args: readonly string[]): string[] => {
  const entries: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? "";
    if (word.startsWith("-")) {
      if (BUILD_VALUE_FLAGS.has(word)) {
        index += 1;
      }
    } else {
      entries.push(word.replace(/^\.\//u, ""));
    }
  }
  return entries;
};

/**
 * The source modules each `bun build` in a Dockerfile bundles. A build whose
 * entries this cannot place as repository sources fails instead of dropping
 * out of the list.
 */
const dockerfileBundleEntrypoints = (dockerfile: string): string[] => {
  const entries: string[] = [];
  for (const instruction of dockerfile
    .replaceAll(/\\\r?\n/gu, " ")
    .split(/\r?\n/u)) {
    if (!/^\s*RUN\b/iu.test(instruction)) {
      continue;
    }
    if (/<<-?\s*["']?\w/u.test(instruction)) {
      panic(`Cannot read a heredoc RUN: ${instruction.trim()}`);
    }
    if (!/\bbuild\b/u.test(instruction)) {
      continue;
    }
    const builds = instruction
      .replace(/^\s*RUN\s+(?:--\S+\s+)*/iu, "")
      .split(/&&|\|\|?|;/u)
      .map((command) =>
        [...command.matchAll(SHELL_WORD)].map(
          ([, double, single, bare]) => double ?? single ?? bare ?? "",
        ),
      )
      .map((words) => {
        let start = 0;
        while (
          words[start] === "env" ||
          ENV_ASSIGNMENT.test(words[start] ?? "")
        ) {
          start += 1;
        }
        return words.slice(start);
      })
      .filter(([program, command]) => program === "bun" && command === "build");
    if (builds.length === 0 && /\bbun\W+build\b/u.test(instruction)) {
      panic(`Cannot read the bun build in: ${instruction.trim()}`);
    }
    for (const words of builds) {
      const sources = buildEntryWords(words.slice(2));
      if (
        sources.length === 0 ||
        sources.some((source) => !ENTRY_SOURCE.test(source))
      ) {
        panic(`Cannot place the sources of: ${words.join(" ")}`);
      }
      entries.push(...sources);
    }
  }
  return sortedSet(entries);
};

const isValkeyClientSpecifier = (specifier: string) =>
  VALKEY_CLIENT_PACKAGES.some(
    (name) => specifier === name || specifier.startsWith(`${name}/`),
  );

/** Whether a module's source opens, or can open, a Valkey connection. */
const loadsValkeyClient = (file: string, source: string): boolean => {
  const transpiler = file.endsWith("x") ? transpilers.tsx : transpilers.ts;
  const runnable = source.replace(/^#![^\n]*/u, "");
  const imports = transpiler.scanImports(runnable);
  if (
    imports.some(({ path: specifier }) => isValkeyClientSpecifier(specifier))
  ) {
    return true;
  }
  // Types are gone from the transpiled code, so only value uses remain.
  const program = parseSource(
    "module.js",
    transpiler.transformSync(runnable),
  ).program;
  let importsBun = imports.some(({ path: specifier }) => specifier === "bun");
  let namesClient = false;
  walk(program, (node) => {
    if (node.type === "Identifier") {
      importsBun ||= node.name === "Bun";
      namesClient ||= BUN_CLIENT_NAMES.has(node.name);
    } else if (
      node.type === "MemberExpression" &&
      node.computed &&
      node.property.type === "Literal" &&
      typeof node.property.value === "string"
    ) {
      namesClient ||= BUN_CLIENT_NAMES.has(node.property.value);
    }
  });
  return importsBun && namesClient;
};

const sources = new Map<string, string>();
const sourceOf = (file: string): string => {
  let source = sources.get(file);
  if (source === undefined) {
    source = SOURCE_FILE.test(file)
      ? readFileSync(path.join(ROOT, file), "utf-8")
      : "";
    sources.set(file, source);
  }
  return source;
};

const GATE_BINDING_NAME = new RegExp(
  `\\b(?:${PUBLISHER_GATE_BINDINGS.join("|")})\\b`,
  "u",
);
const transpiled = new Map<string, string>();
const transpiledOf = (file: string): string => {
  let code = transpiled.get(file);
  if (code === undefined) {
    code = SOURCE_FILE.test(file)
      ? (file.endsWith("x") ? transpilers.tsx : transpilers.ts).transformSync(
          sourceOf(file).replace(/^#![^\n]*/u, ""),
        )
      : "";
    transpiled.set(file, code);
  }
  return code;
};

/**
 * Whether a module uses a gate binding. An import keeps the exported name
 * whatever local name it binds, and a namespace import reads it as a member,
 * so the name in the transpiled code finds every use; imports left unused
 * are gone from it.
 */
const bindsPublisherGate = (file: string) =>
  file !== PUBLISHER_GATE_HOOK && GATE_BINDING_NAME.test(transpiledOf(file));

const FUNCTION_NODES = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
]);

/** Gate binding calls a module makes while it loads, outside any function. */
const loadTimeGateBindings = (file: string, source: string): string[] => {
  const parsed = parseSource(file, source.replace(/^#![^\n]*/u, ""));
  const bindings = new Set<string>(PUBLISHER_GATE_BINDINGS);
  // Local name to the binding it imports.
  const callees = new Map<string, string>(
    PUBLISHER_GATE_BINDINGS.map((name) => [name, name]),
  );
  for (const { entries } of parsed.module.staticImports) {
    for (const { importName, localName } of entries) {
      // oxc-parser declares the kind as an ambient const enum of strings.
      const kind: string = importName.kind;
      const imported = importName.name ?? "";
      if (kind === "Name" && bindings.has(imported)) {
        callees.set(localName.value, imported);
      }
    }
  }
  const found: string[] = [];
  walk(parsed.program, (node, ancestors) => {
    if (
      (node.type !== "CallExpression" && node.type !== "NewExpression") ||
      ancestors.some(({ type }) => FUNCTION_NODES.has(type))
    ) {
      return;
    }
    const { callee } = node;
    if (callee.type === "Identifier") {
      const name = callees.get(callee.name);
      if (name !== undefined) {
        found.push(name);
      }
    } else if (
      callee.type === "MemberExpression" &&
      callee.property.type === "Identifier" &&
      bindings.has(callee.property.name)
    ) {
      found.push(callee.property.name);
    }
  });
  return found;
};

/** Whether a module calls the registration, as opposed to naming it. */
const registersPublisherGate = (file: string): boolean => {
  let registers = false;
  walk(parseSource("module.js", transpiledOf(file)).program, (node) => {
    registers ||=
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === PUBLISHER_GATE_REGISTRATION;
  });
  return registers;
};

const RUNNER_DIRECTORY = "apps/legal-atlas-runner";

/** The sources the runner's own build script bundles for its images. */
const runnerBundleEntrypoints = (): string[] => {
  const manifest = v.parse(
    v.object({ scripts: v.object({ build: v.string() }) }),
    JSON.parse(
      readFileSync(path.join(ROOT, RUNNER_DIRECTORY, "package.json"), "utf-8"),
    ),
  );
  return sortedSet(
    manifest.scripts.build
      .split("&&")
      .map((command) =>
        [...command.matchAll(SHELL_WORD)].map(
          ([, double, single, bare]) => double ?? single ?? bare ?? "",
        ),
      )
      .filter(([program, command]) => program === "bun" && command === "build")
      .flatMap((words) => buildEntryWords(words.slice(2)))
      .map((entry) =>
        repoRelativePath(ROOT, path.resolve(ROOT, RUNNER_DIRECTORY, entry)),
      ),
  );
};

const analysis = (() => {
  const starts = sortedSet([
    ...Object.values(IDENTITY_ENTRYPOINTS).flat(),
    ...NO_VALKEY_ENTRYPOINTS,
    ...runnerBundleEntrypoints(),
  ]);
  const graph = buildImportGraph(ROOT, starts);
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
        loadsClient =
          SOURCE_FILE.test(file) && loadsValkeyClient(file, sourceOf(file));
        clientLoads.set(file, loadsClient);
      }
      return [
        ...use.entries,
        ...(use.dynamicQueue ? ["a run-time queue"] : []),
        ...(loadsClient ? ["a Valkey client"] : []),
        // A computed import could load anything, a client included.
        ...(graph.computedImports.has(file) ? ["a computed import"] : []),
      ].map((found) => `${start} -> ${file}: ${found}`);
    }),
  );
  const gateBinders = new Set<string>();
  const unregisteredPublisherGates = starts.flatMap((start) => {
    // The gate module itself: another repository's process vendors it and
    // registers from its own entry point.
    if (start === PUBLISHER_GATE_INSTALLER) {
      return [];
    }
    const closure = graph.closure(start);
    const binders = [...closure]
      .toSorted(compareCodeUnit)
      .filter(bindsPublisherGate);
    for (const binder of binders) {
      gateBinders.add(binder);
    }
    const binder = binders.at(0);
    const exempt = Object.hasOwn(UNPACED_PUBLISHER_ENTRYPOINTS, start);
    const registrar = PUBLISHER_GATE_REGISTRARS.get(start) ?? start;
    const registered =
      closure.has(registrar) && registersPublisherGate(registrar);
    if (exempt) {
      return binder !== undefined && !registered
        ? []
        : [`${start}: declared unpaced, but needs no exemption`];
    }
    return binder !== undefined && !registered
      ? [`${start} -> ${binder}: reads the gate, registers none`]
      : [];
  });
  // Every import loads before the entry point's first statement, so a module
  // that reads the gate while it loads would stop the process at boot.
  const gateBindingsBeforeRegistration = sortedSet(gateBinders).flatMap(
    (file) =>
      loadTimeGateBindings(file, sourceOf(file)).map(
        (name) => `${file}: calls ${name} while it loads`,
      ),
  );
  return {
    graph,
    failed: graph.failed,
    reached,
    dynamicQueueModules,
    valkeyUsesWithoutIdentity,
    unregisteredPublisherGates,
    gateBindingsBeforeRegistration,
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
      ...Object.values(IDENTITY_ENTRYPOINTS)
        .flat()
        .filter((entrypoint) => !VENDORED_ENTRYPOINTS.has(entrypoint)),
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

test("each bun build form yields its sources or fails", () => {
  expect(
    dockerfileBundleEntrypoints(`FROM oven/bun
RUN --mount=type=cache,target=/root/.bun bun build --aot --asset apps/api/example.json --asset assets --target bun ./apps/api/a.ts
RUN NODE_ENV=production bun build "apps/api/b.ts"; env A=1 bun build 'packages/p/c.tsx'
RUN mkdir -p /out && \\
    bun build \\
      --entry-naming "[name].js" \\
      apps/api/d.ts || true
RUN bun --filter @stll/legal-atlas-runner build`),
  ).toEqual([
    "apps/api/a.ts",
    "apps/api/b.ts",
    "apps/api/d.ts",
    "packages/p/c.tsx",
  ]);
  for (const [unreadable, message] of [
    ["RUN cd apps/api && bun build src/server.ts", "Cannot place"],
    ['RUN ["bun", "build", "apps/api/a.ts"]', "Cannot read"],
    ["RUN bun build --outdir /out", "Cannot place"],
    ["RUN bun build --target bun apps/api/dist/server.js", "Cannot place"],
    ["RUN <<EOF\nbun build apps/api/a.ts\nEOF", "Cannot read a heredoc"],
  ] as const) {
    expect(() => dockerfileBundleEntrypoints(unreadable)).toThrow(message);
  }
});

test("bundles without a Valkey identity load no Valkey client", () => {
  expect(analysis.valkeyUsesWithoutIdentity).toEqual([]);
});

test.each([
  'import { RedisClient } from "bun"; new RedisClient(url);',
  "export const client = new Bun.RedisClient(url);",
  'import * as runtime from "bun"; new runtime.RedisClient(url);',
  'import runtime from "bun"; await runtime.redis.get("k");',
  'const { redis } = await import("bun"); await redis.get("k");',
  'export const read = () => Bun.redis.get("k");',
  'import Redis from "ioredis/built/Redis"; new Redis(url);',
  'import { createClient } from "redis"; createClient();',
  'import { createClient } from "@redis/client"; createClient();',
  'import { GlideClient } from "@valkey/valkey-glide"; GlideClient;',
  'import { Queue } from "bullmq"; new Queue("q");',
  'import { Redis } from "@hocuspocus/extension-redis"; new Redis({});',
  'const Redis = require("ioredis"); new Redis(url);',
  'import Valkey from "iovalkey"; new Valkey(url);',
  'const { redis } = Bun; await redis.get("k");',
])("the Valkey client detector sees %s", (source) => {
  expect(loadsValkeyClient("sample.ts", source)).toBe(true);
});

test.each([
  'import { file } from "bun"; await file("a").text();',
  'export const size = Bun.file("a").size; export const scheme = "rediss:";',
  'import { panic } from "better-result"; panic("redis");',
  '// The redis label.\nexport const size = Bun.file("a").size; export const label = "redis";',
  'import type { RedisClient } from "bun"; export type Client = RedisClient;',
])("the Valkey client detector passes %s", (source) => {
  expect(loadsValkeyClient("sample.ts", source)).toBe(false);
});

test("bundles that can send a publisher request register the gate", () => {
  expect(runnerBundleEntrypoints()).toEqual([
    "apps/api/src/scripts/eu-ecj-refetch.ts",
    "apps/legal-atlas-runner/src/index.ts",
  ]);
  expect(analysis.unregisteredPublisherGates).toEqual([]);
});

let gateScripts: ReturnType<typeof findPublisherGateScripts> | undefined;
/** The repository's gate scripts, read once for the tests that ask of them. */
const repositoryGateScripts = () =>
  (gateScripts ??= findPublisherGateScripts({
    root: ROOT,
    passOver: new Set(SERVER_ONLY_GATE_MODULES),
  }));

test("every script that can send a publisher request registers the gate first", () => {
  const { registrars, registrationIn, scripts, unfollowed, unresolved } =
    repositoryGateScripts();
  // A module the walk cannot follow is read by hand before it is listed.
  expect([...unfollowed.keys()].toSorted(compareCodeUnit)).toEqual(
    Object.keys(UNFOLLOWED_GATE_MODULES).toSorted(compareCodeUnit),
  );
  expect(registrars().toSorted(compareCodeUnit)).toEqual(
    GATE_REGISTRARS.toSorted(compareCodeUnit),
  );
  expect(
    [...unresolved].flatMap((file) =>
      unresolvedSpecifiers(file)
        .filter((target) => !isDerivedOutput(target.replace(/\.js$/u, "")))
        .map((target) => `${file} -> ${target}`),
    ),
  ).toEqual([]);
  const registrations = scripts.map(({ file, registration, through }) => {
    const registrar = PUBLISHER_GATE_REGISTRARS.get(file);
    return {
      file,
      through,
      registration:
        registrar === undefined ? registration : registrationIn(registrar),
    };
  });
  expect(
    registrations.filter(
      ({ file, registration }) =>
        registration.type !== "first" &&
        !Object.hasOwn(UNREGISTERED_GATE_SCRIPTS, file),
    ),
  ).toEqual([]);
  // An entry that registers, or no longer reaches the gate, leaves the list.
  expect(
    registrations
      .filter(({ registration }) => registration.type === "none")
      .map(({ file }) => file)
      .toSorted(compareCodeUnit),
  ).toEqual(Object.keys(UNREGISTERED_GATE_SCRIPTS).toSorted(compareCodeUnit));
});

test("the unpaced gate is loaded only where it is listed", () => {
  const { importersOf } = repositoryGateScripts();
  expect(importersOf(UNPACED_PUBLISHER_GATE).toSorted(compareCodeUnit)).toEqual(
    [...UNPACED_GATE_IMPORTERS, ...UNPACED_GATE_TESTS].toSorted(
      compareCodeUnit,
    ),
  );
});

const GATE_SCRIPT_MODULES = {
  [PUBLISHER_GATE_HOOK]: `export const getPublisherRequestGate = () => gate;
export const registerPublisherRequestGate = () => {};`,
  "client.ts": `import { getPublisherRequestGate } from "./${PUBLISHER_GATE_HOOK}";
export class ReadError extends Error {}
export const readPage = async () => getPublisherRequestGate();`,
  "registry.ts": `import { readPage } from "./client.ts";
const readers = new Map();
readers.set("page", readPage);
export { readers };
export * from "./client.ts";`,
};

test("a test that loads the unpaced gate, itself or through a helper, is an importer", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "unpaced-gate-importers-"));
  try {
    const files = {
      "unpaced.ts": "export const UNPACED = {};",
      "helper.ts": 'export { UNPACED } from "./unpaced.ts";',
      "direct.test.ts": 'import { UNPACED } from "./unpaced.ts"; UNPACED;',
      "indirect.spec.ts": 'import { UNPACED } from "./helper.ts"; UNPACED;',
      "apart.test.ts": "export {};",
    };
    for (const [file, text] of Object.entries(files)) {
      await Bun.write(path.join(root, file), text);
    }
    const { importersOf } = findPublisherGateScripts({
      root,
      files: Object.keys(files),
    });
    expect(importersOf("unpaced.ts").toSorted(compareCodeUnit)).toEqual([
      "direct.test.ts",
      "helper.ts",
      "indirect.spec.ts",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["script.ts", "broken.test.ts"])(
  "a source that does not parse stops the walk by its name: %s",
  async (file) => {
    const root = mkdtempSync(path.join(tmpdir(), "unparsed-gate-source-"));
    try {
      await Bun.write(path.join(root, file), "export const = ;");
      expect(() =>
        findPublisherGateScripts({ root, files: [file] }).importersOf("a.ts"),
      ).toThrow(`Cannot parse ${file}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.each([
  ["await import(process.argv[2]);", ["loader.ts"]],
  [`await import(\`./\${process.argv[2]}.ts\`);`, ["loader.ts"]],
  ["await import(/* the module asked for */ process.argv[2]);", ["loader.ts"]],
  ["await import /* spaced */ (process.argv[2]);", ["loader.ts"]],
  ['await import("./apart.ts" + process.argv[2]);', ["loader.ts"]],
  [String.raw`await import("./apart.ts\")" + process.argv[2]);`, ["loader.ts"]],
  ['await import("./apart.ts");', []],
  ["await import(`./apart.ts`);", []],
  ["// import(process.argv[2])", []],
])(
  "a script apart from the gate that loads %s through a helper is reported as unfollowed: %j",
  async (statement, expected) => {
    const root = mkdtempSync(path.join(tmpdir(), "computed-gate-imports-"));
    try {
      const files = {
        "apart.ts": "export const apart = 1;",
        "loader.ts": `export const load = async () => { ${statement}
};`,
        "script.ts": 'import { load } from "./loader.ts"; await load();',
      };
      for (const [file, text] of Object.entries(files)) {
        await Bun.write(path.join(root, file), text);
      }
      const { scripts, unfollowed } = findPublisherGateScripts({
        root,
        files: ["script.ts"],
      });
      expect(scripts).toEqual([]);
      expect([...unfollowed.keys()]).toEqual(expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a script whose helper imports a missing module is reported as unresolved", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "missing-gate-imports-"));
  try {
    const files = {
      "helper.ts":
        'import { absent } from "./absent.ts"; export const run = () => absent();',
      "script.ts": 'import { run } from "./helper.ts"; run();',
    };
    for (const [file, text] of Object.entries(files)) {
      await Bun.write(path.join(root, file), text);
    }
    const { unresolved } = findPublisherGateScripts({
      root,
      files: ["script.ts"],
    });
    expect([...unresolved]).toEqual(["helper.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const registrationOfScript = async (source: string) => {
  const root = mkdtempSync(path.join(tmpdir(), "publisher-gate-scripts-"));
  try {
    const files = {
      ...GATE_SCRIPT_MODULES,
      "script.ts": `import { registerPublisherRequestGate } from "./${PUBLISHER_GATE_HOOK}";
import { ReadError, readPage } from "./client.ts";
import { readers } from "./registry.ts";
${source}`,
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      await Bun.write(path.join(root, file), text);
    }
    const { scripts } = findPublisherGateScripts({
      root,
      files: ["script.ts"],
    });
    const registration = scripts.at(0)?.registration;
    return registration?.type === "misplaced"
      ? registration.reason
      : (registration?.type ?? "not a gate script");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test.each([
  ["await readPage();", "none"],
  ['await readers.get("page")();', "none"],
  ['const { readPage: read } = await import("./registry.ts"); read();', "none"],
  ["const { readPage: read } = await import(`./registry.ts`); read();", "none"],
  ["registerPublisherRequestGate(); await readPage();", "first"],
  [
    "const main = async () => { registerPublisherRequestGate(); await readPage(); }; if (import.meta.main) { await main(); }",
    "first",
  ],
  [
    "export const run = async () => await readPage(); if (import.meta.main) { registerPublisherRequestGate(); await run(); }",
    "first",
  ],
  [
    "export const run = async () => await readPage(); registerPublisherRequestGate(); if (import.meta.main) { await run(); }",
    "registers in every process that imports it",
  ],
  [
    'if (process.argv[2] === "a") { registerPublisherRequestGate(); await readPage(); } else { await readPage(); }',
    "registers only in a branch",
  ],
  [
    'const a = async () => { registerPublisherRequestGate(); await readPage(); }; if (process.argv[2] === "a") { await a(); } else { await readPage(); }',
    "registers only in a branch",
  ],
  [
    'const main = async () => { if (process.argv[2] === "a") { await readPage(); return; } registerPublisherRequestGate(); await readPage(); }; await main();',
    `registers after client.ts: export readPage`,
  ],
  [
    "const main = async () => { registerPublisherRequestGate(); await main(); }; readPage();",
    "registers only when it calls itself",
  ],
  ["console.log(new ReadError().message);", "not a gate script"],
  [
    'const { ReadError: Failure } = await import("./client.ts"); new Failure();',
    "not a gate script",
  ],
  ["export const read = readPage;", "not a gate script"],
])("the script check reads %s as: %s", async (source, expected) => {
  expect(await registrationOfScript(source)).toBe(expected);
});

test("no module reads the publisher gate while it loads", () => {
  expect(analysis.gateBindingsBeforeRegistration).toEqual([]);
});

test("gate bindings are found under any import name", () => {
  const sample = (source: string) => ({
    load: loadTimeGateBindings("sample.ts", source),
  });
  expect(
    sample(`import { getPublisherRequestGate as gate } from "hook";
const slot = gate().createPublisherRequestSlot(config);`),
  ).toEqual({ load: ["getPublisherRequestGate"] });
  expect(
    sample(`import * as policy from "policy";
export const reserve = policy.createPublisherGateSlot("usoud-cz");`),
  ).toEqual({ load: ["createPublisherGateSlot"] });
  const deferred = `import { createPublisherSlot as slotFor } from "policy";
export const reserve = () => slotFor("cz-us");`;
  expect(sample(deferred)).toEqual({ load: [] });
  // The alias still marks the module as a gate binder.
  expect(GATE_BINDING_NAME.test(transpilers.ts.transformSync(deferred))).toBe(
    true,
  );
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

// The committed manifest's commands, read as data: what infrastructure grants.
const manifestCommands = (): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(
    readFileSync(
      path.join(ROOT, "packages/redis-config/valkey-acl.gen.json"),
      "utf-8",
    ),
  );
  if (typeof parsed !== "object" || parsed === null) {
    return panic("The Valkey ACL manifest is not an object");
  }
  return Object.fromEntries(
    Object.entries(parsed).map(([identity, entry]: [string, unknown]) => [
      identity,
      typeof entry === "object" && entry !== null && "commands" in entry
        ? entry.commands
        : undefined,
    ]),
  );
};

// Read once, before the tests, like the analysis above.
const usedCommands = identityCommands(analysis.graph);

// A freshness check: it compares the committed list with the same discovery
// that writes it. What the discovery must find is pinned by the tests below,
// whose expectations are written out by hand.
test("each identity's committed commands match command discovery", () => {
  expect(manifestCommands()).toEqual(usedCommands);
});

test("collaboration gets its pub/sub, its room lease and no queue commands", () => {
  const commands = new Set(usedCommands.collaboration);
  expect(
    Object.fromEntries(
      [
        // The Redis extension's publisher and subscriber, and the subscriber
        // count it reads to find peers with a document open.
        "PUBLISH",
        "SUBSCRIBE",
        "UNSUBSCRIBE",
        "PUBSUB|NUMSUB",
        // The room authority's lease scripts, run with EVAL, and Redlock's
        // scripts, which ioredis runs with EVALSHA.
        "EVAL",
        "EVALSHA",
        "GET",
        "SET",
        "PEXPIRE",
        "DEL",
        // BullMQ's worker loop and queue reads, which collaboration never
        // loads.
        "BZPOPMIN",
        "RPOPLPUSH",
        "XADD",
        "ZADD",
        "HGETALL",
      ].map((command) => [command, commands.has(command)]),
    ),
  ).toEqual({
    PUBLISH: true,
    SUBSCRIBE: true,
    UNSUBSCRIBE: true,
    "PUBSUB|NUMSUB": true,
    EVAL: true,
    EVALSHA: true,
    GET: true,
    SET: true,
    PEXPIRE: true,
    DEL: true,
    BZPOPMIN: false,
    RPOPLPUSH: false,
    XADD: false,
    ZADD: false,
    HGETALL: false,
  });
});

test("the document worker gets BullMQ's worker loop and nothing it never runs", () => {
  const commands = new Set(usedCommands["document-processing"]);
  expect(
    Object.fromEntries(
      [
        "EVALSHA",
        // moveToActive and moveToFinished.
        "RPOPLPUSH",
        "ZPOPMIN",
        "HMGET",
        "XADD",
        // The relay, orphan cleanup and the worker list, which no
        // document-processing code calls.
        "TIME",
        "SCAN",
        "CLIENT|LIST",
      ].map((command) => [command, commands.has(command)]),
    ),
  ).toEqual({
    EVALSHA: true,
    RPOPLPUSH: true,
    ZPOPMIN: true,
    HMGET: true,
    XADD: true,
    TIME: false,
    SCAN: false,
    "CLIENT|LIST": false,
  });
});
