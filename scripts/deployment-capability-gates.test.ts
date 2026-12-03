import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

// A capability gate on a deployment reads its family's declaration
// (`AZURE_FOUNDRY_FAMILIES`), never the provider or family by name: a name
// check is how a dropped or added capability goes unnoticed. These files may
// still compare against the provider or a family by name, because they own
// the shape of the provider's stored config, settings body or settings row,
// not a capability. Each count may only shrink.
const NAME_CHECKS_ALLOWED = {
  "apps/api/src/handlers/ai-config/validate-provider.ts": 2,
  "apps/api/src/handlers/organization-settings/update-ai-config.ts": 8,
  "apps/api/src/lib/ai-provider-probe.ts": 1,
  "apps/api/src/lib/chat-model-selection.ts": 2,
  // The regional route refusal and two narrowings of the stored config.
  "apps/api/src/lib/tanstack-ai-models.ts": 3,
  "apps/web/src/components/ai-config-role-model-picker.tsx": 1,
  "apps/web/src/components/ai-config-role-models.logic.ts": 14,
  "apps/web/src/routes/_protected.settings/organization/-components/organization/ai-provider-rows.tsx": 2,
} as const satisfies Record<string, number>;

const NAME_CHECK =
  /[!=]==\s*"azure_foundry"|"azure_foundry"\s*[!=]==|\b(?:deploymentFamily|family)\s*[!=]==\s*"(?:openai|anthropic)"/gu;

const ROOT = path.resolve(import.meta.dir, "..");

const isProductSource = (file: string): boolean =>
  !/\.(?:test|type-test|dom\.test)\.tsx?$/u.test(file) &&
  !file.includes("/tests/") &&
  !file.includes("/__fixtures__/");

test("no capability gate names a deployment provider or family", () => {
  const counts: Record<string, number> = {};
  for (const app of ["apps/api/src", "apps/web/src"]) {
    for (const rel of new Bun.Glob("**/*.{ts,tsx}").scanSync(
      path.join(ROOT, app),
    )) {
      const file = `${app}/${rel}`;
      if (!isProductSource(file)) {
        continue;
      }
      const hits =
        readFileSync(path.join(ROOT, file), "utf-8").match(NAME_CHECK)
          ?.length ?? 0;
      if (hits > 0) {
        counts[file] = hits;
      }
    }
  }
  const allowed: Record<string, number> = NAME_CHECKS_ALLOWED;
  const over = Object.entries(counts).filter(
    ([file, hits]) => hits > (allowed[file] ?? 0),
  );
  expect(over).toEqual([]);
  // A file that no longer names the provider drops out of the list.
  expect(
    Object.keys(allowed).filter((file) => counts[file] === undefined),
  ).toEqual([]);
});
