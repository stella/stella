// A load that failed says so beside a way to try again.
//
// A message such as "This task could not be loaded." on its own leaves the
// person on a dead screen. In the mobile app, any `…loadFailed`-like message
// drawn in markup shares that markup with something to press: LoadFailedCard
// (the usual answer), RetryButton, or a control of its own.
//
// Flagged:
//   return <Text>{t("loadFailed")}</Text>;
//   return <><Header /><Text>{t("loadOneFailed")}</Text></>;
//
// Accepted:
//   <LoadFailedCard error={error} onRetry={reload} title={t("loadFailed")} />
//   <View><Text>{t("loadFailed")}</Text><Button onPress={reload} /></View>
//   <View><Text>{t("loadMoreFailed")}</Text>{retryButton(more)}</View>
//   Alert.alert(t("loadFailed"));   (not markup)
import type { Plugin } from "@oxlint/plugins";

import {
  type AstNode,
  everyNode,
  FUNCTION_NODE_TYPES,
  getCalleeName,
  isAstNode,
  jsxName,
  staticStringValue,
} from "./utils.ts";

// An upload that failed is a write: its form is still there to send again.
const FAILED_LOAD_KEY = /(?:^|\.)\w*(?<!up)load\w*failed$/iu;
const WAY_ON = new Set(["action", "onPress", "onRetry"]);

const isWayOn = (node: AstNode): boolean =>
  node.type === "JSXAttribute"
    ? WAY_ON.has(jsxName(node.name) ?? "")
    : node.type === "CallExpression" &&
      /retry/iu.test(getCalleeName(node.callee) ?? "");

// The whole markup around the message: up to the function that draws it.
const outermostMarkup = (node: AstNode): AstNode | null => {
  let markup: AstNode | null = null;
  let current: unknown = node.parent;
  while (isAstNode(current) && !FUNCTION_NODE_TYPES.has(current.type)) {
    if (current.type === "JSXElement" || current.type === "JSXFragment") {
      markup = current;
    }
    current = current.parent;
  }
  return markup;
};

export default {
  meta: { name: "mobile-load-failure-needs-retry" },
  rules: {
    "mobile-load-failure-needs-retry": {
      meta: {
        type: "problem",
        docs: {
          description: "A failed load offers a way to try again",
        },
        messages: {
          deadEnd:
            "This failed load leaves the person with nothing to press. Show it with LoadFailedCard (`onRetry`), or put a RetryButton in the same markup.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const key = staticStringValue(node.arguments.at(0));
            if (key === null || !FAILED_LOAD_KEY.test(key)) {
              return;
            }
            const markup = isAstNode(node) ? outermostMarkup(node) : null;
            if (markup !== null && !everyNode(markup).some(isWayOn)) {
              context.report({ messageId: "deadEnd", node });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
