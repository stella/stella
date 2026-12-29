import { expect, test } from "bun:test";
import path from "node:path";

const SOURCE_ROOT = path.join(import.meta.dir, "..");
/** A call that has a provider check or store a key. */
const KEY_CALL =
  /\["(?:ai-config"\]\s*\.post\(|validate-provider"\]\s*\.post\()/u;

/** Each file that sends a key, and the file that shows its refusal. */
const REFUSAL_SHOWN_IN: Record<string, string> = {
  "components/require-ai-key.tsx": "components/require-ai-key.tsx",
  "routes/_protected.settings/organization/-components/organization/use-ai-config-form.ts":
    "routes/_protected.settings/organization/-components/organization/ai-config-card.tsx",
  "routes/onboarding/-components/onboarding-wizard.tsx":
    "routes/onboarding/-components/onboarding-wizard.tsx",
  "routes/onboarding/-components/steps/ai-step.tsx":
    "routes/onboarding/-components/steps/ai-step.tsx",
};

const read = async (file: string) =>
  await Bun.file(path.join(SOURCE_ROOT, file)).text();

test("every place that sends a provider key shows the shared refusal", async () => {
  const senders: string[] = [];
  for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(SOURCE_ROOT)) {
    if (!file.includes(".test.") && KEY_CALL.test(await read(file))) {
      senders.push(file);
    }
  }
  expect(senders.toSorted()).toEqual(Object.keys(REFUSAL_SHOWN_IN).toSorted());
  for (const file of Object.values(REFUSAL_SHOWN_IN)) {
    expect(await read(file), file).toContain("<AIProviderRefusal");
  }
});
