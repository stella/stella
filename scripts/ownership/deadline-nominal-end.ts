import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "deadline-nominal-end",
  capability: "Deadline calculation and nominal period arithmetic",
  owner: ["packages/deadlines/"],
  summary:
    "`@stll/deadlines` owns nominal ISO calendar arithmetic and the public " +
    "configuration-driven `createDeadlineCalculator` engine; `computeDeadline` " +
    "binds 16 built-in statutory rule sets (AT, AU, CA, CH, CZ, DE, FR, GB, " +
    "HU, IL, IT, JP, NL, PL, SK, US) with optional subnational subdivision " +
    "support. It reuses Temporal from `@stll/time`, configures trigger " +
    "inclusion, counting, month ends, adjustment direction, weekend days and " +
    "court closures, and explains each shift with a rule source. The " +
    "replaceable holiday adapter alone reads the generated global holiday " +
    "table exported from the pinned `holidays` package (247 countries and " +
    "651 subdivisions, 2020–2030, plus statutory-oracle-verified CZ 2016–2027 " +
    "and SK 2019–2027). Unsupported jurisdictions, subdivisions, dates, table " +
    "failures and bounded-adjustment failures return typed errors.",
  enforcement: { kind: "none" },
} as const satisfies OwnershipEntry;
