import { eslintCompatPlugin } from "@oxlint/plugins";

import { getPropertyName, staticStringValue } from "./utils.ts";

const DELIVERY_KEYS = new Set(["downloadUrl", "download_url"]);
const OWNER_CALLS = new Set(["deliverFile", "describeFileDelivery"]);

export default eslintCompatPlugin({
  meta: { name: "no-ad-hoc-file-delivery" },
  rules: {
    "no-ad-hoc-file-delivery": {
      meta: {
        type: "problem",
        messages: {
          deliveryOwner:
            "Use the shared FileDelivery owner for download responses. It keeps file identity, expiry and text handling consistent across MCP, chat, CLI and HTTP.",
        },
      },
      create(context) {
        const path = context.filename.replaceAll("\\", "/");
        if (
          /(?:\.test|\.gen)\.ts$/u.test(path) ||
          path.includes("/lib/file-delivery/") ||
          // Host file references are input supplied by the MCP host.
          path.endsWith("/mcp/document-file-upload.ts") ||
          // Native editor control messages carry a byte transport for the session.
          path.endsWith("/entities/open-desktop-edit-session.ts") ||
          path.endsWith("/entities/checkpoint-folio-collab-room.ts")
        ) {
          return {};
        }
        return {
          Property(node) {
            if (node.parent.type !== "ObjectExpression") {
              return;
            }
            const key = node.computed
              ? staticStringValue(node.key)
              : getPropertyName(node.key);
            if (key === null || !DELIVERY_KEYS.has(key)) {
              return;
            }
            const call = node.parent.parent;
            if (
              call.type === "CallExpression" &&
              call.callee.type === "Identifier" &&
              OWNER_CALLS.has(call.callee.name)
            ) {
              return;
            }
            context.report({ node, messageId: "deliveryOwner" });
          },
          TSPropertySignature(node) {
            const key = node.computed
              ? staticStringValue(node.key)
              : getPropertyName(node.key);
            if (key !== null && DELIVERY_KEYS.has(key)) {
              context.report({ node, messageId: "deliveryOwner" });
            }
          },
        };
      },
    },
  },
});
