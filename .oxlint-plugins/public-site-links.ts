import { eslintCompatPlugin } from "@oxlint/plugins";

import { filenameForContext } from "./utils.ts";

// The one module that may spell a public-site address; a test proves each of
// its paths against the pages the landing build emits.
const OWNER_PATH = "/packages/api-contract/src/public-site.ts";
// `https://stll.app` or `https://www.stll.app`, then a path, query, fragment
// or the end: `https://stll.app.example` and `https://my.stll.app` are other
// hosts.
const PUBLIC_SITE_URL = /https?:\/\/(?:www\.)?stll\.app(?![\w-]|\.\w)/iu;
// One leading slash: `//host` is protocol-relative and `/\host` reaches
// another host in browsers, so neither is an in-app path.
const IN_APP_PATH = /^\/(?![/\\])/u;

// A template's decoded text, so `\u0073tll.app` reads as `stll.app`; an
// invalid escape has no cooked value and is checked as written.
const templateText = (quasi: {
  value: { raw: string; cooked?: string | null };
}): string => quasi.value.cooked ?? quasi.value.raw;

export default eslintCompatPlugin({
  meta: { name: "public-site-links" },
  rules: {
    "no-public-site-literal": {
      meta: {
        type: "problem",
        messages: {
          literal:
            "Link to the public site through publicSiteUrl() or PUBLIC_SITE_ORIGIN from @stll/api-contract/public-site; add a missing page there so the landing test proves it exists.",
        },
      },
      createOnce(context) {
        return {
          before() {
            return !filenameForContext(context).endsWith(OWNER_PATH);
          },
          Literal(node) {
            if (
              typeof node.value === "string" &&
              PUBLIC_SITE_URL.test(node.value)
            ) {
              context.report({ node, messageId: "literal" });
            }
          },
          TemplateLiteral(node) {
            if (
              node.quasis.some((quasi) =>
                PUBLIC_SITE_URL.test(templateText(quasi)),
              )
            ) {
              context.report({ node, messageId: "literal" });
            }
          },
        };
      },
    },
    "no-raw-in-app-href": {
      meta: {
        type: "problem",
        messages: {
          inAppHref:
            "Link to an in-app path with the router's Link (`to` and `params`), which is typed against the route tree; a raw anchor path is never checked.",
        },
      },
      createOnce(context) {
        return {
          JSXOpeningElement(node) {
            // Only the native anchor: `<Navigation.a>` is a component that
            // may type its own navigation.
            if (node.name.type !== "JSXIdentifier" || node.name.name !== "a") {
              return;
            }
            const href = node.attributes.findLast(
              (attribute) =>
                attribute.type === "JSXAttribute" &&
                attribute.name.type === "JSXIdentifier" &&
                attribute.name.name === "href",
            );
            if (href?.type !== "JSXAttribute") {
              return;
            }
            const expression =
              href.value?.type === "JSXExpressionContainer"
                ? href.value.expression
                : href.value;
            const head =
              expression?.type === "TemplateLiteral"
                ? expression.quasis.at(0)
                : undefined;
            const text =
              expression?.type === "Literal" &&
              typeof expression.value === "string"
                ? expression.value
                : head === undefined
                  ? undefined
                  : templateText(head);
            if (text !== undefined && IN_APP_PATH.test(text)) {
              context.report({ node: href, messageId: "inAppHref" });
            }
          },
        };
      },
    },
  },
});
