import { eslintCompatPlugin } from "@oxlint/plugins";

import { getImportedName, isFileIn } from "./utils.ts";

const HOTKEY_MODULES = new Set([
  "@tanstack/hotkeys",
  "@tanstack/react-hotkeys",
]);

// useFormatForDisplay reads the provider's platform, which is not the
// hydration-safe one.
const AMBIENT_EXPORTS = new Set([
  "detectPlatform",
  "formatForDisplay",
  "useFormatForDisplay",
]);

const ALLOWED_FILES = [
  "apps/web/src/lib/hotkeys.ts",
  "apps/web/src/hooks/use-hydration-safe-hotkey-platform.ts",
  // Checks the owner's labels with an explicit platform, outside a component.
  "apps/web/src/lib/hotkeys.logic.test.ts",
];

export default eslintCompatPlugin({
  meta: { name: "no-ambient-hotkey-format" },
  rules: {
    "no-ambient-hotkey-format": {
      meta: {
        type: "problem",
        messages: {
          ambientHotkeyFormat:
            "Ambient hotkey platform reads can differ between SSR and hydration. Use useFormatHotkey() or useHydrationSafeHotkeyPlatform().",
        },
      },
      createOnce(context) {
        return {
          before() {
            return !isFileIn(context, ALLOWED_FILES);
          },
          ImportDeclaration(node) {
            if (!HOTKEY_MODULES.has(node.source.value)) {
              return;
            }

            for (const specifier of node.specifiers) {
              if (specifier.type === "ImportNamespaceSpecifier") {
                context.report({
                  node: specifier,
                  messageId: "ambientHotkeyFormat",
                });
                continue;
              }

              if (specifier.type !== "ImportSpecifier") {
                continue;
              }

              const importedName = getImportedName(specifier);
              if (importedName !== null && AMBIENT_EXPORTS.has(importedName)) {
                context.report({
                  node: specifier,
                  messageId: "ambientHotkeyFormat",
                });
              }
            }
          },
        };
      },
    },
  },
});
