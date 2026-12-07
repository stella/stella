import { eslintCompatPlugin } from "@oxlint/plugins";
// One owner decides what an empty collection says:
// `CollectionEmpty` (`apps/web/src/components/collection-empty.tsx`). A page
// hands it its search and filters and its first-use copy, and it shows the
// first-use copy only while neither narrows the list; a miss names the query
// and offers the way back. A page that picks between the two itself drifts:
// a search that matched nothing showed "Create your first contact", and a
// filtered matters list showed the bare word "Empty".
//
// Flags:
//   <EmptyScreen title={...} />          (a first-use screen outside the owner)
//   <Button onClick={clear}>{t("common.clearSearch")}</Button>
//                                        (a hand-built search-miss recovery)
//
// Allows:
//   <CollectionEmpty layout="page" search={...} filters={...}
//     noRecords={<EmptyScreen title={...} />} />
//   <SearchField clearLabel={t("common.clearSearch")} />

import {
  elementName,
  filenameForContext,
  isAstNode,
  isIdentifier,
  isTestFile,
  jsxName,
  staticStringValue,
} from "./utils.ts";

const OWNER = "apps/web/src/components/collection-empty.tsx";

// Screens of surfaces that have no search and no filter, each with why. The
// first-use screen there cannot be reached through a miss.
const UNNARROWED_SCREENS = [
  // A matter's overview: no search or filter; the screen shows while the
  // matter has no activity at all.
  "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/overview-view.tsx",
  // The upload screen a matter's document views end on. Their filter and find
  // misses branch off before it (`FilteredEmptyState`, the find's own line).
  "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/empty-state.tsx",
];

const FIRST_USE_SCREEN = "EmptyScreen";
const CLEAR_SEARCH_KEYS = new Set(["common.clearSearch", "clearSearch"]);

// Whether `node` sits in the `noRecords` prop of a `CollectionEmpty`.
const isCollectionNoRecords = (node: unknown): boolean => {
  let current: unknown = isAstNode(node) ? node.parent : undefined;
  while (isAstNode(current)) {
    if (
      current.type === "JSXAttribute" &&
      jsxName(current.name) === "noRecords"
    ) {
      const opening: unknown = current.parent;
      return (
        isAstNode(opening) &&
        opening.type === "JSXOpeningElement" &&
        jsxName(opening.name) === "CollectionEmpty"
      );
    }
    current = current.parent;
  }
  return false;
};

// `t("common.clearSearch")` (or a namespaced `tCommon("clearSearch")`) shown
// as an element's text: a button's label, not a prop such as `clearLabel`.
const isClearSearchText = (node: unknown): boolean => {
  if (
    !isAstNode(node) ||
    node.type !== "CallExpression" ||
    !isIdentifier(node.callee)
  ) {
    return false;
  }
  if (!/^t(?:[A-Z]\w*)?$/u.test(node.callee.name)) {
    return false;
  }
  const args: unknown = node.arguments;
  const key = Array.isArray(args) ? staticStringValue(args.at(0)) : null;
  if (key === null || !CLEAR_SEARCH_KEYS.has(key)) {
    return false;
  }
  const container: unknown = node.parent;
  if (!isAstNode(container) || container.type !== "JSXExpressionContainer") {
    return false;
  }
  const holder: unknown = container.parent;
  return (
    isAstNode(holder) &&
    (holder.type === "JSXElement" || holder.type === "JSXFragment")
  );
};

const OWNER_HINT =
  "Render `CollectionEmpty` from '@/components/collection-empty' with the list's search and filters";

export default eslintCompatPlugin({
  meta: { name: "collection-empty-owner" },
  rules: {
    "collection-empty-owner": {
      meta: {
        type: "problem",
        messages: {
          firstUseScreen: `Do not render the first-use \`EmptyScreen\` directly: a search or filter that matches nothing would show it. ${OWNER_HINT}, and pass the screen as its \`noRecords\`.`,
          handBuiltMiss: `Do not build a search-miss state by hand: it drifts from the one that names the query. ${OWNER_HINT}; it offers "Clear search" itself.`,
        },
        schema: [],
      },
      createOnce(context) {
        const mayRender = () => {
          const filename = filenameForContext(context);
          return filename.endsWith(OWNER) || isTestFile(filename);
        };
        const isUnnarrowedScreen = () => {
          const filename = filenameForContext(context);
          return UNNARROWED_SCREENS.some((file) => filename.endsWith(file));
        };
        return {
          JSXElement(node) {
            if (
              elementName(node) === FIRST_USE_SCREEN &&
              !mayRender() &&
              !isUnnarrowedScreen() &&
              !isCollectionNoRecords(node)
            ) {
              context.report({ node, messageId: "firstUseScreen" });
            }
          },
          CallExpression(node) {
            if (isClearSearchText(node) && !mayRender()) {
              context.report({ node, messageId: "handBuiltMiss" });
            }
          },
        };
      },
    },
  },
});
