import { panic } from "better-result";
import path from "node:path";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";
import { sha256Hex } from "@stll/sha256/bun";

import {
  canonicalOracleJson,
  oracleComparableSurface,
} from "./body-resolution-oracle-snapshot";

const index = v.pipe(v.number(), v.integer(), v.minValue(0));
const node = v.union([
  v.tuple([
    v.literal("v"),
    v.union([v.string(), v.number(), v.boolean(), v.null()]),
  ]),
  v.tuple([v.literal("a"), v.array(index)]),
  v.tuple([v.literal("o"), v.array(v.tuple([v.string(), index]))]),
]);
const schema = v.object({
  version: v.literal(1),
  identityToken: v.literal("@@DECISION_ID@@"),
  frames: v.array(
    v.tuple([
      index,
      v.picklist(["stored", "hydrated"]),
      index,
      v.picklist(["preserve", "supplemented"]),
    ]),
  ),
  nodes: v.array(node),
  hydrations: v.array(v.tuple([index, index])),
});

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export const FULL_OUTPUT_REFERENCE_FILE = path.resolve(
  import.meta.dir,
  "../fixtures/body-resolution-reference/full-output-snapshot.json",
);
/** Pinned digest of `FULL_OUTPUT_REFERENCE_FILE`; the recorder rewrites it. */
export const FULL_OUTPUT_REFERENCE_SHA256 =
  "c552b4a115e80ae3ff2c92a6f328545cf01afed1a193b041e151e0b3891564f4";
const IDENTITY_TOKEN = "@@DECISION_ID@@";

export type FullOutputReferencePhase = "stored" | "hydrated";
export type FullOutputReferenceScope = "preserve" | "supplemented";
export type FullOutputReferenceFrame = {
  cell: number;
  phase: FullOutputReferencePhase;
  scope: FullOutputReferenceScope;
  /** The cell's decision id, stored as the identity token. */
  identity: string;
  value: unknown;
};

/**
 * The recorded file for these frames and hydration starts: every value is
 * stored once in a children-first graph, object keys sorted, and each frame's
 * decision id replaced by the identity token. The inverse of the decoder in
 * `readFullOutputReference`.
 */
export const encodeFullOutputReference = (
  frames: readonly FullOutputReferenceFrame[],
  hydrations: ReadonlyMap<number, number>,
): string => {
  const nodes: unknown[] = [];
  const positions = new Map<string, number>();
  const intern = (entry: unknown): number => {
    const key = JSON.stringify(entry);
    const known = positions.get(key);
    if (known !== undefined) {
      return known;
    }
    nodes.push(entry);
    positions.set(key, nodes.length - 1);
    return nodes.length - 1;
  };
  const encode = (value: unknown, identity: string): number => {
    if (typeof value === "string") {
      if (value.includes(IDENTITY_TOKEN)) {
        panic("A recorded string already contains the identity token");
      }
      return intern(["v", value.replaceAll(identity, () => IDENTITY_TOKEN)]);
    }
    if (
      value === null ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      return intern(["v", value]);
    }
    if (Array.isArray(value)) {
      return intern(["a", value.map((item) => encode(item, identity))]);
    }
    if (typeof value === "object") {
      return intern([
        "o",
        Object.entries(value)
          .filter(([, item]) => item !== undefined)
          .toSorted(([a], [b]) => compareCodeUnit(a, b))
          .map(([key, item]) => [key, encode(item, identity)]),
      ]);
    }
    return panic(`Unrecordable full reference value: ${typeof value}`);
  };
  const encodedFrames = frames.map(
    ({ cell, phase, scope, identity, value }) => [
      cell,
      phase,
      encode(value, identity),
      scope,
    ],
  );
  return `${JSON.stringify({
    version: 1,
    // oxlint-disable-next-line no-secret-in-log-sink/no-secret-in-log-sink -- the snapshot format's placeholder for a synthetic decision id, written to a committed test fixture; never logged
    identityToken: IDENTITY_TOKEN,
    frames: encodedFrames,
    nodes,
    hydrations: [...hydrations].toSorted(([a], [b]) => a - b),
  })}\n`;
};

/** Recorded values only: no reference resolver, renderer, or moving source input. */
export const readFullOutputReference = async () => {
  const bytes = await Bun.file(FULL_OUTPUT_REFERENCE_FILE).bytes();
  if (sha256Hex(bytes) !== FULL_OUTPUT_REFERENCE_SHA256) {
    panic(
      "Recorded full reader outputs changed without an explicit capture update",
    );
  }
  const raw: unknown = JSON.parse(new TextDecoder().decode(bytes));
  const snapshot = v.parse(schema, raw);
  const hydrations = new Map(snapshot.hydrations);
  if (hydrations.size !== snapshot.hydrations.length) {
    panic("Duplicate reference hydration counter");
  }
  const frames = new Map(
    snapshot.frames.map(([cell, phase, root, scope]) => [
      `${String(cell)}:${phase}`,
      { root, scope },
    ]),
  );
  if (frames.size !== snapshot.frames.length) {
    panic("Duplicate full reference frame");
  }
  const decode = (position: number, identity: string): Json => {
    const value = snapshot.nodes[position];
    if (value === undefined) {
      panic("Missing full reference data node");
    }
    switch (value[0]) {
      case "v":
        return typeof value[1] === "string"
          ? value[1].replaceAll(snapshot.identityToken, () => identity)
          : value[1];
      case "a":
        if (value[1].some((child) => child >= position)) {
          panic("Full reference data is not an acyclic value graph");
        }
        return value[1].map((child) => decode(child, identity));
      case "o":
        if (value[1].some(([, child]) => child >= position)) {
          panic("Full reference data is not an acyclic value graph");
        }
        return Object.fromEntries(
          value[1].map(([key, child]) => [key, decode(child, identity)]),
        );
      default:
        value satisfies never;
        return panic("Unknown full reference data node");
    }
  };
  return {
    sha256: sha256Hex(bytes),
    hydrations: hydrations as ReadonlyMap<number, number>,
    hydrationStartsFor: (cell: number) => hydrations.get(cell),
    entries: snapshot.frames.map(([cell, phase, , scope]) => ({
      cell,
      phase,
      scope,
    })),
    has: (cell: number, phase: "stored" | "hydrated") =>
      frames.has(`${String(cell)}:${phase}`),
    require: (cell: number, phase: "stored" | "hydrated", identity: string) => {
      const frame = frames.get(`${String(cell)}:${phase}`);
      if (frame === undefined) {
        return panic(
          `A full reference capture is required for ${String(cell)}:${phase}`,
        );
      }
      return { scope: frame.scope, value: decode(frame.root, identity) };
    },
  };
};

const comparable = (value: unknown) =>
  canonicalOracleJson(oracleComparableSurface(value));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `current`, keeping the recorded value of each field and web view that the
 *  oracle reads as equal (it ignores `class` attributes). */
const keepRecordedWhereEqual = (
  recorded: unknown,
  current: unknown,
): unknown => {
  if (comparable(recorded) === comparable(current)) {
    return recorded;
  }
  if (!isRecord(recorded) || !isRecord(current)) {
    return current;
  }
  return Object.fromEntries(
    Object.entries(current).map(([key, item]) => {
      const before = recorded[key];
      if (
        key === "web" &&
        Array.isArray(item) &&
        Array.isArray(before) &&
        item.length === before.length
      ) {
        return [
          key,
          item.map((view: unknown, position) => {
            const recordedView: unknown = before[position];
            return comparable({ web: [recordedView] }) ===
              comparable({ web: [view] })
              ? recordedView
              : view;
          }),
        ];
      }
      return [key, comparable(before) === comparable(item) ? before : item];
    }),
  );
};

/**
 * The frames a re-record writes, in the recorded order. Only a `preserve`
 * frame takes the current output: a `supplemented` frame is the output before
 * an intended change, which the oracle compares the current output against,
 * so it keeps its recorded value and its current output is never read. Within
 * a preserve frame, each field and web view the oracle reads as equal keeps
 * its recorded bytes, so a re-record changes only what the oracle compares.
 */
export const rerecordFullOutputFrames = (
  reference: Pick<
    Awaited<ReturnType<typeof readFullOutputReference>>,
    "entries" | "require"
  >,
  current: {
    identityOf: (cell: number) => string;
    currentOutputOf: (cell: number, phase: FullOutputReferencePhase) => unknown;
  },
): FullOutputReferenceFrame[] =>
  reference.entries.map(({ cell, phase, scope }) => {
    const identity = current.identityOf(cell);
    const recorded = reference.require(cell, phase, identity).value;
    return {
      cell,
      phase,
      scope,
      identity,
      value:
        scope === "supplemented"
          ? recorded
          : keepRecordedWhereEqual(
              recorded,
              current.currentOutputOf(cell, phase),
            ),
    };
  });
