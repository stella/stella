import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { createStellaStyleEditorPreset } from "@/api/lib/style-set-editor";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read the built-in stella style preset as editor settings, the starting " +
    "point for a new style set. Takes no arguments and reads no stored data.",
  permissions: { styleSet: ["use"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
} satisfies HandlerConfig;

// oxlint-disable-next-line typescript/require-await -- safe handlers must remain async generators for Result.gen error capture.
export default createSafeRootHandler(config, async function* () {
  const editor = yield* Result.ok(createStellaStyleEditorPreset());
  return Result.ok({ settings: editor.settings });
});
