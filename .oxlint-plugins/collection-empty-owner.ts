import { eslintCompatPlugin } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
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
//   <UploadFirstUseScreen />             (a named first-use screen, likewise)
//   <Button onClick={clear}>{t("common.clearSearch")}</Button>
//                                        (a hand-built search-miss recovery)
// and, in a file that renders a search field (`SearchField`, or an input of
// type "search"), the empty states the field can reach:
//   <ListEmpty>...</ListEmpty>           (the empty row of a searchable list)
//   <p>{t("inspector.mailbox.noMatches", { query })}</p>
//                                        (miss copy shown as text: a key
//                                         ending in noMatch, noMatches or
//                                         noResults; a combobox's own
//                                         `ComboboxEmpty` is the primitive's)
//   <CollectionEmpty search={null} />    (a search the empty state ignores)
//
// Allows:
//   <CollectionEmpty layout="page" search={...} filters={...}
//     noRecords={<EmptyScreen title={...} />} />
//   const UploadFirstUseScreen = () => <EmptyScreen ... />;
//                                        (a first-use screen that needs hooks:
//                                         named `*FirstUseScreen`, and itself
//                                         rendered only as a noRecords)
//   <SearchField clearLabel={t("common.clearSearch")} />
//   <CollectionMissNote query={query}
//     line={(missed) => t("sso.picker.noMatch", { query: missed })} />
//                                        (a miss beside fallback rows that
//                                         stay listed: the owner's one line,
//                                         handed the query to name)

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
];

const FIRST_USE_SCREEN = "EmptyScreen";
// A component that wraps `EmptyScreen` (to call hooks for its action) carries
// this suffix, and the rule holds its uses to `noRecords` in turn.
const NAMED_FIRST_USE_SCREEN_SUFFIX = "FirstUseScreen";
const LIST_EMPTY = "ListEmpty";
// The last segment of a translation key that words a search miss.
const MISS_COPY_KEY = /(?:^|\.)no(?:Find|Search)?(?:Matches|Match|Results)$/u;
const CLEAR_SEARCH_KEYS = new Set(["common.clearSearch", "clearSearch"]);

// The nearest prop `node` sits in, and the element that prop belongs to.
const enclosingProp = (
  node: unknown,
): { prop: string | null; element: string | null } | null => {
  let current: unknown = isAstNode(node) ? node.parent : undefined;
  while (isAstNode(current)) {
    if (current.type === "JSXAttribute") {
      const opening: unknown = current.parent;
      return {
        prop: jsxName(current.name),
        element:
          isAstNode(opening) && opening.type === "JSXOpeningElement"
            ? jsxName(opening.name)
            : null,
      };
    }
    current = current.parent;
  }
  return null;
};

// Whether `node` sits in the `noRecords` prop of a `CollectionEmpty`.
const isCollectionNoRecords = (node: unknown): boolean => {
  const holder = enclosingProp(node);
  return holder?.prop === "noRecords" && holder.element === "CollectionEmpty";
};

// The owner's elements whose props word an empty state or a miss.
const OWNER_ELEMENTS = new Set(["CollectionEmpty", "CollectionMissNote"]);

// Whether `node` is in any prop of an owner element: `CollectionEmpty`'s
// `noRecords` copy, or the line `CollectionMissNote` names the query in.
const isCollectionProp = (node: unknown): boolean =>
  OWNER_ELEMENTS.has(enclosingProp(node)?.element ?? "");

// The name of the function `node` is the body of, when it has one.
const enclosingFunctionName = (node: unknown): string | null => {
  let current: unknown = isAstNode(node) ? node.parent : undefined;
  while (isAstNode(current)) {
    if (
      current.type === "FunctionDeclaration" ||
      current.type === "FunctionExpression" ||
      current.type === "ArrowFunctionExpression"
    ) {
      if (isIdentifier(current.id)) {
        return current.id.name;
      }
      const holder: unknown = current.parent;
      if (
        isAstNode(holder) &&
        holder.type === "VariableDeclarator" &&
        isIdentifier(holder.id)
      ) {
        return holder.id.name;
      }
      return null;
    }
    current = current.parent;
  }
  return null;
};

// `<SearchField>`, or an `<input>`/`<Input>` of type "search".
const isSearchFieldOpening = (node: unknown): boolean => {
  if (!isAstNode(node) || node.type !== "JSXOpeningElement") {
    return false;
  }
  const name = jsxName(node.name);
  if (name === "SearchField") {
    return true;
  }
  if (name !== "input" && name !== "Input") {
    return false;
  }
  const attributes: unknown = node.attributes;
  return (
    Array.isArray(attributes) &&
    attributes.some(
      (attribute: unknown) =>
        isAstNode(attribute) &&
        attribute.type === "JSXAttribute" &&
        jsxName(attribute.name) === "type" &&
        staticStringValue(attribute.value) === "search",
    )
  );
};

// Empties a list primitive owns: it shows them only while its own input's
// filter leaves nothing, beside the query the reader is typing.
const INPUT_OWNED_EMPTIES = new Set([
  "AutocompleteEmpty",
  "ComboboxEmpty",
  "CommandEmpty",
]);

// Whether `node` is text an element shows (through any `?:` or `&&`), not a
// prop, a return value or an argument; and not an input-owned empty's text.
const isShownText = (node: unknown): boolean => {
  let current: unknown = node;
  let parent: unknown = isAstNode(node) ? node.parent : undefined;
  while (
    isAstNode(parent) &&
    (parent.type === "ConditionalExpression" ||
      parent.type === "LogicalExpression" ||
      parent.type === "ParenthesizedExpression") &&
    (parent.type !== "ConditionalExpression" || parent.test !== current)
  ) {
    current = parent;
    parent = parent.parent;
  }
  if (!isAstNode(parent) || parent.type !== "JSXExpressionContainer") {
    return false;
  }
  const holder: unknown = parent.parent;
  if (
    !isAstNode(holder) ||
    (holder.type !== "JSXElement" && holder.type !== "JSXFragment")
  ) {
    return false;
  }
  return !INPUT_OWNED_EMPTIES.has(elementName(holder) ?? "");
};

// A translation call whose key words a search miss, shown as an element's
// text outside `CollectionEmpty`.
const isMissCopy = (node: unknown): boolean => {
  if (
    !isAstNode(node) ||
    node.type !== "CallExpression" ||
    !isIdentifier(node.callee) ||
    !/^t(?:[A-Z]\w*)?$/u.test(node.callee.name)
  ) {
    return false;
  }
  const args: unknown = node.arguments;
  const key = Array.isArray(args) ? staticStringValue(args.at(0)) : null;
  return (
    key !== null &&
    MISS_COPY_KEY.test(key) &&
    isShownText(node) &&
    !isCollectionProp(node)
  );
};

// `<CollectionEmpty search={null}>`: the empty state told there is no search.
const ignoresSearch = (node: unknown): boolean => {
  if (
    !isAstNode(node) ||
    node.type !== "JSXOpeningElement" ||
    jsxName(node.name) !== "CollectionEmpty"
  ) {
    return false;
  }
  const attributes: unknown = node.attributes;
  return (
    Array.isArray(attributes) &&
    attributes.some((attribute: unknown) => {
      if (
        !isAstNode(attribute) ||
        attribute.type !== "JSXAttribute" ||
        jsxName(attribute.name) !== "search"
      ) {
        return false;
      }
      const value: unknown = attribute.value;
      return (
        isAstNode(value) &&
        value.type === "JSXExpressionContainer" &&
        isAstNode(value.expression) &&
        value.expression.type === "Literal" &&
        value.expression.value === null
      );
    })
  );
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
          missBesideSearch: `This file renders a search field, so this empty state can be reached by a search that matches nothing. ${OWNER_HINT}; it names the query and keeps the first-use copy for a list that is truly empty.`,
          searchIgnored: `This file renders a search field: pass that search to \`CollectionEmpty\` instead of \`search={null}\`, or a miss reads as an empty list.`,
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
        // Empty states a search field in the same file could reach; reported
        // once the whole file is read, since the field may come later.
        let hasSearchField = false;
        let reachable: {
          node: ESTree.Node;
          messageId: "missBesideSearch" | "searchIgnored";
        }[] = [];
        return {
          before() {
            hasSearchField = false;
            reachable = [];
          },
          JSXOpeningElement(node) {
            if (isSearchFieldOpening(node)) {
              hasSearchField = true;
            }
            if (ignoresSearch(node) && !mayRender()) {
              reachable.push({ node, messageId: "searchIgnored" });
            }
          },
          JSXElement(node) {
            const name = elementName(node);
            if (name === null || mayRender()) {
              return;
            }
            if (name === LIST_EMPTY) {
              reachable.push({ node, messageId: "missBesideSearch" });
              return;
            }
            const firstUse =
              name === FIRST_USE_SCREEN
                ? !(enclosingFunctionName(node) ?? "").endsWith(
                    NAMED_FIRST_USE_SCREEN_SUFFIX,
                  )
                : name.endsWith(NAMED_FIRST_USE_SCREEN_SUFFIX);
            if (
              firstUse &&
              !isUnnarrowedScreen() &&
              !isCollectionNoRecords(node)
            ) {
              context.report({ node, messageId: "firstUseScreen" });
            }
          },
          CallExpression(node) {
            if (mayRender()) {
              return;
            }
            if (isClearSearchText(node)) {
              context.report({ node, messageId: "handBuiltMiss" });
            } else if (isMissCopy(node)) {
              reachable.push({ node, messageId: "missBesideSearch" });
            }
          },
          "Program:exit"() {
            if (hasSearchField) {
              for (const { node, messageId } of reachable) {
                context.report({ node, messageId });
              }
            }
          },
        };
      },
    },
  },
});
