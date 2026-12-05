import { panic } from "better-result";
import path from "node:path";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";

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

/** Recorded values only: no reference resolver, renderer, or moving source input. */
export const readFullOutputReference = async () => {
  const file = path.resolve(
    import.meta.dir,
    "../fixtures/body-resolution-reference/full-output-snapshot.json",
  );
  const bytes = await Bun.file(file).bytes();
  if (
    sha256Hex(bytes) !==
    "df235a92084bd2ea871cc2bc48727f3f43ee725deeb43311231e90ba94aabc6e"
  ) {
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
