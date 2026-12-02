import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import { sha256Hex } from "@stll/sha256/bun";

export const canonicalOracleJson = (value: unknown): string =>
  JSON.stringify(value, (_key: string, item: unknown): unknown =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).toSorted(([a], [b]) => compareCodeUnit(a, b)),
        )
      : item,
  );

export const bodyOracleFingerprint = (value: unknown): string =>
  sha256Hex(canonicalOracleJson(value));

export const oracleTextToken = (text: string): [string, number] => [
  sha256Hex(text).slice(0, 32),
  text.length,
];

export const oracleResultDirectory = (pid: number): string =>
  path.resolve(
    import.meta.dir,
    "../../../../../.cache",
    `body-resolution-oracle-${pid}`,
  );

export const normalizedOracleIdentity = (value: unknown, id: string): unknown =>
  JSON.parse(canonicalOracleJson(value).replaceAll(id, "$decision"));
