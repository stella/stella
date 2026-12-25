// Calendar days and schedule decisions come from their owners.
//
// `no-utc-user-day`: a user-facing "today" is the calendar day in the user's
// or organization's zone, read through `todayFor(zone)` from `@stll/time`. The
// UTC day is a different day for hours around local midnight, so these
// spellings of it are rejected where a person sees or acts on the day:
//   Temporal.Now.plainDateISO("UTC") (and plainDateTimeISO / zonedDateTimeISO)
//   Temporal.Now.instant().toZonedDateTimeISO("UTC")
//   todayFor("UTC")
//   <x>.toISOString().slice(0, 10) / .substring(0, 10) / .substr(0, 10)
//   <x>.toISOString().split("T")[0] / .split("T").at(0)
//   Temporal.Now.instant().toString().slice(0, 10)
//   <x>.getUTCDate() / getUTCDay() / getUTCMonth() / getUTCFullYear()
//
// `no-wall-clock-scheduler-decision`: a scheduler task decides on the slot it
// was due for (`ctx.dueAt`, a `DueSlot` built from the job's `nextRunAt`), not
// on the wall clock at the moment the runner got to it. A late tick otherwise
// sees the next day and skips or repeats the slot. Rejected in task modules:
//   new Date()   Date.now()   Temporal.Now.<any>()
//
// `no-viewer-day-comparison`: whether a stored date is past, due or in bounds
// is decided on the calendar of whoever keeps it: the organization's
// (`useIsPastOrganizationDay`, `useOrganizationToday`) or a named zone
// (`useDayReading`). The day of the person's device can be a day off, so it is
// rejected as an operand of `<`, `<=`, `>`, `>=`, `==`, `!=`, `===`, `!==` and
// `Temporal.PlainDate.compare`, spelled in place or through a `const`:
//   localISODate()   appToday()   getPickerToday()
//   Temporal.Now.plainDateISO()   todayFor(Temporal.Now.timeZoneId())
//   Temporal.Now.instant().toZonedDateTimeISO(Temporal.Now.timeZoneId())
// A day passed on as an argument or a property is outside this syntax guard.
// It has no budget; its first week is the dated rollout of the same name in
// scripts/guard-rollouts.
//
// `no-local-day-format`: a stored calendar day has no time zone, so formatting
// it in the reader's zone names the day before to everyone west of UTC. Read in
//   <format>.dateTime(<value>, <options>)
//   <value>.toLocaleDateString(<locale>, <options>)   toLocaleString
//   new Intl.DateTimeFormat(<locale>, <options>).format(<value>)   formatToParts
// The value is such a day when it is `plainDateEpoch(…)`, or `new Date(…)` or
// `parseDeterministicDate(…)` of a midnight `…T00:00:00Z` template or of a field
// that ends in `Date` or `On` or is `dueAt`, read in place, destructured or
// through a `const`. Its options must then set `timeZone` to UTC: the
// `UTC_*_FORMAT` constants of `apps/web/src/lib/relative-time.ts` do. Options
// that this file does not show are read by name only when they come from that
// module. Its first week is the dated rollout of the same name.
//
// Existing sites of the first two are budgeted per file, enclosing function and
// spelling in scripts/calendar-day-ledger.json (no line numbers, a reason per
// row). A budget can only shrink: a hit beyond it fails, and so does a budget
// the code no longer reaches, until the row is lowered or removed. Regenerate
// with `bun scripts/calendar-day-ledger.ts --write`.

import type { Context, ESTree, Plugin, Variable } from "@oxlint/plugins";

import ledger from "../scripts/calendar-day-ledger.json" with { type: "json" };
import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import { createBudgetLedger, staleReportNode } from "./budget-ledger.ts";
import {
  type AstNode,
  filenameForContext,
  getImportedName,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isMemberAccess,
  memberPropertyName,
  patternKeyFor,
  repoRelativeFilename,
  resolveVariable,
  stableInitializer,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";

const USER_DAY_RULE = "no-utc-user-day";
const SCHEDULER_RULE = "no-wall-clock-scheduler-decision";
const VIEWER_DAY_RULE = "no-viewer-day-comparison";
const LOCAL_DAY_FORMAT_RULE = "no-local-day-format";
const LEDGER_PATH = "scripts/calendar-day-ledger.json";

const { tracker: budgetTracker, staleMessage: STALE_MESSAGE } =
  createBudgetLedger(LEDGER_PATH, ledger);

const UTC_ZONE_NOW_METHODS = new Set([
  "plainDateISO",
  "plainDateTimeISO",
  "zonedDateTimeISO",
]);
const UTC_DAY_GETTERS = new Set([
  "getUTCDate",
  "getUTCDay",
  "getUTCFullYear",
  "getUTCMonth",
]);
const PREFIX_SLICERS = new Set(["slice", "substr", "substring"]);
const ISO_SERIALIZERS = new Set(["toISOString", "toJSON"]);

const memberCall = (
  node: unknown,
): { object: AstNode; method: string; args: unknown[] } | null => {
  const call = unwrapExpression(node);
  if (call?.type !== "CallExpression") {
    return null;
  }
  const callee = unwrapExpression(call.callee);
  if (callee?.type !== "MemberExpression") {
    return null;
  }
  const method = memberPropertyName(callee);
  const object = unwrapExpression(callee.object);
  if (method === null || object === null) {
    return null;
  }
  return {
    object,
    method,
    args: Array.isArray(call.arguments) ? call.arguments : [],
  };
};

/** `Temporal.Now` or `globalThis.Temporal.Now`. */
const isTemporalNow = (node: unknown): boolean => {
  const member = unwrapExpression(node);
  if (
    member?.type !== "MemberExpression" ||
    memberPropertyName(member) !== "Now"
  ) {
    return false;
  }
  const temporal = unwrapExpression(member.object);
  if (isIdentifier(temporal, "Temporal")) {
    return true;
  }
  return (
    temporal?.type === "MemberExpression" &&
    memberPropertyName(temporal) === "Temporal" &&
    isIdentifier(unwrapExpression(temporal.object), "globalThis")
  );
};

const numberValue = (node: unknown): number | null =>
  isAstNode(node) && node.type === "Literal" && typeof node.value === "number"
    ? node.value
    : null;

/** `Temporal.Now.instant()`. */
const isNowInstant = (node: unknown): boolean => {
  const call = memberCall(node);
  return call?.method === "instant" && isTemporalNow(call.object);
};

/** `<x>.toISOString()` / `.toJSON()` / `Temporal.Now.instant().toString()`. */
const isoTimestampSource = (node: unknown): string | null => {
  const call = memberCall(node);
  if (call === null) {
    return null;
  }
  if (ISO_SERIALIZERS.has(call.method)) {
    return `${call.method}()`;
  }
  if (call.method === "toString" && isNowInstant(call.object)) {
    return "Temporal.Now.instant().toString()";
  }
  return null;
};

/** The banned user-day spelling at a call, or null. */
const utcUserDayAtCall = (node: unknown): string | null => {
  if (!isAstNode(node)) {
    return null;
  }
  const call = memberCall(node);
  if (call === null) {
    const callee = unwrapExpression(node.callee);
    const args = Array.isArray(node.arguments) ? node.arguments : [];
    if (
      isIdentifier(callee, "todayFor") &&
      staticStringValue(args.at(0)) === "UTC"
    ) {
      return 'todayFor("UTC")';
    }
    return null;
  }
  if (
    UTC_ZONE_NOW_METHODS.has(call.method) &&
    isTemporalNow(call.object) &&
    staticStringValue(call.args.at(0)) === "UTC"
  ) {
    return `Temporal.Now.${call.method}("UTC")`;
  }
  if (
    call.method === "toZonedDateTimeISO" &&
    staticStringValue(call.args.at(0)) === "UTC" &&
    isNowInstant(call.object)
  ) {
    return 'Temporal.Now.instant().toZonedDateTimeISO("UTC")';
  }
  if (UTC_DAY_GETTERS.has(call.method) && call.args.length === 0) {
    return `${call.method}()`;
  }
  if (
    PREFIX_SLICERS.has(call.method) &&
    numberValue(call.args.at(0)) === 0 &&
    numberValue(call.args.at(1)) === 10
  ) {
    const source = isoTimestampSource(call.object);
    return source === null ? null : `${source}.${call.method}(0, 10)`;
  }
  if (call.method === "at" && numberValue(call.args.at(0)) === 0) {
    const split = memberCall(call.object);
    if (
      split?.method === "split" &&
      staticStringValue(split.args.at(0)) === "T"
    ) {
      const source = isoTimestampSource(split.object);
      return source === null ? null : `${source}.split("T").at(0)`;
    }
  }
  return null;
};

/** `<x>.toISOString().split("T")[0]`. */
const utcUserDayAtMember = (node: unknown): string | null => {
  if (
    !isAstNode(node) ||
    node.computed !== true ||
    numberValue(node.property) !== 0
  ) {
    return null;
  }
  const split = memberCall(node.object);
  if (
    split?.method !== "split" ||
    staticStringValue(split.args.at(0)) !== "T"
  ) {
    return null;
  }
  const source = isoTimestampSource(split.object);
  return source === null ? null : `${source}.split("T")[0]`;
};

/** The wall-clock read at a call or construction, or null. */
const wallClockRead = (node: unknown): string | null => {
  if (!isAstNode(node)) {
    return null;
  }
  const args = Array.isArray(node.arguments) ? node.arguments : [];
  if (node.type === "NewExpression") {
    return isIdentifier(unwrapExpression(node.callee), "Date") &&
      args.length === 0
      ? "new Date()"
      : null;
  }
  const call = memberCall(node);
  if (call === null) {
    return null;
  }
  if (call.method === "now" && isIdentifier(call.object, "Date")) {
    return "Date.now()";
  }
  if (isTemporalNow(call.object)) {
    return `Temporal.Now.${call.method}()`;
  }
  return null;
};

const COMPARISON_OPERATORS = new Set([
  "<",
  "<=",
  ">",
  ">=",
  "==",
  "!=",
  "===",
  "!==",
]);
/** Functions that answer the day of the person's device. */
const VIEWER_DAY_READERS = new Set([
  "appToday",
  "getPickerToday",
  "localISODate",
]);
/** What turns a day into another spelling of a day. */
const DAY_CONVERSIONS = new Set([
  "add",
  "subtract",
  "toPlainDate",
  "toString",
  "with",
]);

/** `Temporal.Now.timeZoneId()`: the zone of the person's device. */
const isDeviceZone = (node: unknown): boolean => {
  const call = memberCall(node);
  return call?.method === "timeZoneId" && isTemporalNow(call.object);
};

/** The spelling of the device's day a value holds, or null. */
const viewerDayRead = (context: Context, value: unknown): string | null => {
  const node = unwrapExpression(value);
  if (node === null) {
    return null;
  }
  if (isIdentifierReference(node)) {
    const variable = resolveVariable(context, node);
    const initializer = variable === null ? null : stableInitializer(variable);
    return initializer === null ? null : viewerDayRead(context, initializer);
  }
  const call = memberCall(node);
  if (call === null) {
    const callee = unwrapExpression(node.callee);
    const args = Array.isArray(node.arguments) ? node.arguments : [];
    if (callee?.type !== "Identifier" || typeof callee.name !== "string") {
      return null;
    }
    // With an argument these read the day of a given instant, not today.
    if (VIEWER_DAY_READERS.has(callee.name) && args.length === 0) {
      return `${callee.name}()`;
    }
    return callee.name === "todayFor" && isDeviceZone(args.at(0))
      ? "todayFor(Temporal.Now.timeZoneId())"
      : null;
  }
  if (call.method === "plainDateISO" && isTemporalNow(call.object)) {
    const zone = call.args.at(0);
    return zone === undefined || isDeviceZone(zone)
      ? "Temporal.Now.plainDateISO()"
      : null;
  }
  if (call.method === "toZonedDateTimeISO" && isNowInstant(call.object)) {
    return isDeviceZone(call.args.at(0))
      ? "Temporal.Now.instant().toZonedDateTimeISO(Temporal.Now.timeZoneId())"
      : null;
  }
  return DAY_CONVERSIONS.has(call.method)
    ? viewerDayRead(context, call.object)
    : null;
};

/** `Temporal.PlainDate.compare(a, b)` or `PlainDate.compare(a, b)`. */
const isPlainDateCompare = (node: unknown): boolean => {
  const call = memberCall(node);
  if (call?.method !== "compare") {
    return false;
  }
  return (
    isIdentifier(call.object, "PlainDate") ||
    (call.object.type === "MemberExpression" &&
      memberPropertyName(call.object) === "PlainDate")
  );
};

const DATE_FORMAT_MODULE = "@/lib/relative-time";
const PINNED_FORMAT_PREFIX = "UTC_";
const DAY_FIELD_NAME = /(?:Date|On)$|^dueAt$/u;
const UTC_MIDNIGHT = /T00:00(?::00(?:\.0+)?)?Z$/u;

/** Calls and constructions that read a stored day as an instant. */
const DAY_PARSERS = new Set(["Date", "parseDeterministicDate"]);

/** The field a destructured binding or parameter reads: `{ dueDate: due }`. */
const destructuredField = (variable: Variable): string | null => {
  const definition = variable.defs.at(0);
  const node: unknown = definition?.node;
  if (variable.defs.length !== 1 || !isAstNode(node)) {
    return null;
  }
  const parameters = Array.isArray(node.params) ? node.params : [];
  const patterns: unknown[] =
    node.type === "VariableDeclarator" ? [node.id] : parameters;
  for (const candidate of patterns) {
    const pattern =
      isAstNode(candidate) && candidate.type === "AssignmentPattern"
        ? candidate.left
        : candidate;
    const key = isAstNode(pattern)
      ? patternKeyFor(pattern, definition?.name)
      : null;
    if (key !== null) {
      return key;
    }
  }
  return null;
};

/** The field that holds the stored day a parser is given, or null. */
const storedDayField = (context: Context, value: unknown): string | null => {
  const node = unwrapExpression(value);
  if (node?.type === "MemberExpression") {
    const name = memberPropertyName(node);
    return name !== null && DAY_FIELD_NAME.test(name) ? `….${name}` : null;
  }
  const variable = isIdentifierReference(node)
    ? resolveVariable(context, node)
    : null;
  if (variable === null) {
    return null;
  }
  const field = destructuredField(variable);
  if (field !== null) {
    return DAY_FIELD_NAME.test(field) ? field : null;
  }
  const initializer = stableInitializer(variable);
  return initializer === null ? null : storedDayField(context, initializer);
};

/** The spelling of a stored calendar day passed to a formatter, or null. */
const storedDayValue = (context: Context, value: unknown): string | null => {
  const node = unwrapExpression(value);
  if (node === null) {
    return null;
  }
  if (isIdentifierReference(node)) {
    const variable = resolveVariable(context, node);
    const initializer = variable === null ? null : stableInitializer(variable);
    return initializer === null ? null : storedDayValue(context, initializer);
  }
  if (node.type === "ConditionalExpression") {
    return (
      storedDayValue(context, node.consequent) ??
      storedDayValue(context, node.alternate)
    );
  }
  if (node.type !== "CallExpression" && node.type !== "NewExpression") {
    return null;
  }
  const callee = unwrapExpression(node.callee);
  const args = Array.isArray(node.arguments) ? node.arguments : [];
  if (isIdentifier(callee, "plainDateEpoch")) {
    return "plainDateEpoch(…)";
  }
  const parser = getPropertyName(callee);
  if (!isIdentifier(callee) || parser === null || !DAY_PARSERS.has(parser)) {
    return null;
  }
  const spelling = node.type === "NewExpression" ? `new ${parser}` : parser;
  const source = unwrapExpression(args.at(0));
  if (source?.type === "TemplateLiteral" && Array.isArray(source.quasis)) {
    const last: unknown = source.quasis.at(-1);
    const text =
      isAstNode(last) &&
      typeof last.value === "object" &&
      last.value !== null &&
      "raw" in last.value
        ? last.value.raw
        : null;
    return typeof text === "string" && UTC_MIDNIGHT.test(text)
      ? `${spelling}(\`…T00:00:00Z\`)`
      : null;
  }
  const field = storedDayField(context, source);
  return field === null ? null : `${spelling}(${field})`;
};

const LOCALE_FORMATTERS = new Set(["toLocaleDateString", "toLocaleString"]);
const INTL_FORMATTERS = new Set(["format", "formatToParts"]);

/** The arguments of `Intl.DateTimeFormat(…)`, in place or through a `const`. */
const intlFormatterArguments = (
  context: Context,
  value: unknown,
): unknown[] | null => {
  const node = unwrapExpression(value);
  if (isIdentifierReference(node)) {
    const variable = resolveVariable(context, node);
    const initializer = variable === null ? null : stableInitializer(variable);
    return initializer === null
      ? null
      : intlFormatterArguments(context, initializer);
  }
  if (node?.type !== "CallExpression" && node?.type !== "NewExpression") {
    return null;
  }
  return isMemberAccess(node.callee, "Intl", "DateTimeFormat") &&
    Array.isArray(node.arguments)
    ? node.arguments
    : null;
};

/** The value and the options of a call that writes a date for a person. */
const dateFormatting = (
  context: Context,
  node: unknown,
): { value: unknown; options: unknown } | null => {
  const call = memberCall(node);
  if (call === null) {
    return null;
  }
  if (call.method === "dateTime") {
    return { value: call.args.at(0), options: call.args.at(1) };
  }
  if (LOCALE_FORMATTERS.has(call.method)) {
    return { value: call.object, options: call.args.at(1) };
  }
  if (!INTL_FORMATTERS.has(call.method)) {
    return null;
  }
  const formatter = intlFormatterArguments(context, call.object);
  return formatter === null
    ? null
    : { value: call.args.at(0), options: formatter.at(1) };
};

/** Only UTC names the stored day; `undefined` is the reader's zone again. */
const isAnotherZone = (value: unknown): boolean => {
  const zone = staticStringValue(value);
  return zone === null
    ? isIdentifier(unwrapExpression(value), "undefined")
    : zone !== "UTC";
};

/** Whether the options are seen to name no time zone, or one other than UTC. */
const leavesZoneOpen = (context: Context, value: unknown): boolean => {
  if (value === undefined) {
    return true;
  }
  const node = unwrapExpression(value);
  if (node === null) {
    return false;
  }
  if (isIdentifierReference(node)) {
    const variable = resolveVariable(context, node);
    if (variable === null) {
      return false;
    }
    const imported = variable.defs.find(({ type }) => type === "ImportBinding");
    if (imported !== undefined) {
      const name = getImportedName(imported.node);
      return (
        name !== null &&
        !name.startsWith(PINNED_FORMAT_PREFIX) &&
        isAstNode(imported.parent) &&
        imported.parent.type === "ImportDeclaration" &&
        staticStringValue(imported.parent.source) === DATE_FORMAT_MODULE
      );
    }
    const initializer = stableInitializer(variable);
    return initializer !== null && leavesZoneOpen(context, initializer);
  }
  if (node.type !== "ObjectExpression" || !Array.isArray(node.properties)) {
    return false;
  }
  return node.properties.every((property: unknown) => {
    if (!isAstNode(property)) {
      return false;
    }
    return property.type === "SpreadElement"
      ? leavesZoneOpen(context, property.argument)
      : property.computed !== true &&
          (getPropertyName(property.key) !== "timeZone" ||
            isAnotherZone(property.value));
  });
};

export default {
  meta: { name: "calendar-day" },
  rules: {
    "no-utc-user-day": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          utcDay:
            "`{{pattern}}` is the UTC calendar day, not the user's: use `todayFor(zone)` from @stll/time with the user's or organization's zone. Ledger key: {{key}}",
          stale: STALE_MESSAGE,
        },
      },
      createOnce(context) {
        const tracker = budgetTracker(USER_DAY_RULE);
        const check = (node: ESTree.Node, pattern: string | null) => {
          const report =
            pattern === null ? null : tracker.record(node, pattern, "utcDay");
          if (report !== null) {
            context.report({ node, ...report });
          }
        };
        return {
          before() {
            tracker.reset(filenameForContext(context));
          },
          CallExpression(node) {
            check(node, utcUserDayAtCall(node));
          },
          MemberExpression(node) {
            check(node, utcUserDayAtMember(node));
          },
          "Program:exit"(node) {
            for (const report of tracker.stale()) {
              context.report({ node: staleReportNode(node), ...report });
            }
          },
        };
      },
    },
    [VIEWER_DAY_RULE]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          viewerDay:
            "`{{pattern}}` is the day on the person's device: compare a stored date with the day of whoever keeps it, `useIsPastOrganizationDay()` or `useOrganizationToday()` for the organization, `useDayReading(timeZone)` for a named zone.",
        },
      },
      createOnce(context) {
        const check = (node: ESTree.Node, operands: readonly unknown[]) => {
          const pattern = operands
            .map((operand) => viewerDayRead(context, operand))
            .find((read) => read !== null);
          if (
            pattern === undefined ||
            !guardEnforcesLine({
              file: repoRelativeFilename(context),
              guard: VIEWER_DAY_RULE,
              line: context.sourceCode.getLocFromIndex(node.range[0]).line,
            })
          ) {
            return;
          }
          context.report({ node, messageId: "viewerDay", data: { pattern } });
        };
        return {
          BinaryExpression(node) {
            if (COMPARISON_OPERATORS.has(node.operator)) {
              check(node, [node.left, node.right]);
            }
          },
          CallExpression(node) {
            if (isPlainDateCompare(node)) {
              check(node, node.arguments);
            }
          },
        };
      },
    },
    [LOCAL_DAY_FORMAT_RULE]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          localDay:
            '`{{pattern}}` is a calendar day without a time zone: format it with `timeZone: "UTC"` (in the web app a `UTC_*_FORMAT` of @/lib/relative-time), or it reads as the day before west of UTC.',
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const formatting = dateFormatting(context, node);
            if (formatting === null) {
              return;
            }
            const pattern = storedDayValue(context, formatting.value);
            if (
              pattern === null ||
              !leavesZoneOpen(context, formatting.options) ||
              !guardEnforcesLine({
                file: repoRelativeFilename(context),
                guard: LOCAL_DAY_FORMAT_RULE,
                line: context.sourceCode.getLocFromIndex(node.range[0]).line,
              })
            ) {
              return;
            }
            context.report({ node, messageId: "localDay", data: { pattern } });
          },
        };
      },
    },
    "no-wall-clock-scheduler-decision": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          wallClock:
            "`{{pattern}}` reads the wall clock in a scheduler task: decide on `ctx.dueAt` (the slot the job was due for). Ledger key: {{key}}",
          stale: STALE_MESSAGE,
        },
      },
      createOnce(context) {
        const tracker = budgetTracker(SCHEDULER_RULE);
        const check = (node: ESTree.Node) => {
          const pattern = wallClockRead(node);
          const report =
            pattern === null
              ? null
              : tracker.record(node, pattern, "wallClock");
          if (report !== null) {
            context.report({ node, ...report });
          }
        };
        return {
          before() {
            tracker.reset(filenameForContext(context));
          },
          NewExpression(node) {
            check(node);
          },
          CallExpression(node) {
            check(node);
          },
          "Program:exit"(node) {
            for (const report of tracker.stale()) {
              context.report({ node: staleReportNode(node), ...report });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
