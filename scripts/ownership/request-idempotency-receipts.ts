import { readdirSync, readFileSync } from "node:fs";

import { compareCodeUnit } from "@stll/collation";
import {
  identifierKeyName,
  isKeyValueProperty,
  type ObjectExpression,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

import type { OwnershipEntry } from "../ownership-types.ts";

// Deriving the published scope from declarations prevents documentation drift.
const handlersDirectory = new URL(
  "../../apps/api/src/handlers/",
  import.meta.url,
);
const declares = (options: ObjectExpression, name: string, value: string) =>
  options.properties.some(
    (entry) =>
      isKeyValueProperty(entry, options) &&
      identifierKeyName(entry) === name &&
      entry.value.type === "Literal" &&
      entry.value.value === value,
  );

type ReplayCommit = "receipt" | "handler";

const replayHandlers = (commit: ReplayCommit) =>
  readdirSync(handlersDirectory, {
    recursive: true,
    encoding: "utf-8",
  })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .filter((file) => {
      const source = readFileSync(new URL(file, handlersDirectory), "utf-8");
      if (!source.includes("idempotency:")) {
        return false;
      }
      const { program } = parseSource(file, source);
      const declarations: ObjectExpression[] = [];
      walk(program, (node, ancestors) => {
        if (
          isKeyValueProperty(node, ancestors.at(-1)) &&
          identifierKeyName(node) === "idempotency" &&
          node.value.type === "ObjectExpression"
        ) {
          declarations.push(node.value);
          return "skip-children";
        }
        return undefined;
      });
      return declarations.some(
        (options) =>
          declares(options, "type", "replay") &&
          declares(options, "commit", "handler") === (commit === "handler"),
      );
    })
    .toSorted(compareCodeUnit)
    .map((file) => `\`apps/api/src/handlers/${file}\``)
    .join(", ");

export default {
  id: "request-idempotency-receipts",
  capability: "Claiming, replaying and retaining create request receipts",
  owner: ["apps/api/src/lib/idempotency/request-receipts.ts"],
  summary: () =>
    `One owner claims create intents, replays completed JSON responses, commits writes with their replay responses in one transaction, releases rolled-back intents and sweeps expired unlocked receipts. Pending rows become eligible after two minutes; the hourly bounded sweep skips active transaction locks. Callers use its scoped operations; the receipt table stays private to this owner except for its focused lifecycle declaration, membership cleanup and shared aggregate lock acquisition. Organization removal deletes the departing member's receipts in the removal transaction; active receipt owners cause a retryable conflict instead of a lock-order inversion. Removing one matter membership retains bounded organization-level coordination so other matters cannot duplicate committed creates. Account deletion cascades to every user receipt. Generic replay is limited to these writes, derived from their replay declarations. DB-only, in one transaction around the handler: ${replayHandlers("receipt")}. Long work (a model call, stored files), whose handler completes the receipt in the transaction that writes its result and skips it when it stored nothing: ${replayHandlers("handler")}. Durable uploads, native-dedup flows, background handoffs and the detached feedback store retain their existing lifecycle; only flows with existing native deduplication retain that guarantee. Scoped safe handlers without replay declarations reject Idempotency-Key rather than accepting it silently.`,
  enforcement: {
    kind: "import",
    specifiers: ["@/api/db/schema", "@/api/db/schema/request-idempotency"],
    names: ["requestIdempotencyReceipts"],
    allowed: [
      {
        path: "apps/api/src/db/entity-feature-gate-repair.ts",
        reason:
          "Schema metadata enumeration only; no receipt rows read or written.",
      },
      {
        path: "apps/api/src/lib/idempotency/request-receipt-transition-spec.ts",
        reason:
          "Declares the receipt lifecycle graph for the transition owner.",
      },
      {
        path: "apps/api/src/lib/member-assignment-offboarding.ts",
        reason:
          "Deletes the departing organization member's receipts in the membership-removal transaction and declares the cleanup disposition.",
      },
      {
        path: "apps/api/src/lib/db/aggregate-lock.ts",
        reason:
          "Owns the principal-scoped NOWAIT receipt lock set and records each held receipt in the shared aggregate lock history.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
