// Suppression hygiene.
//
// Keeps lint/type suppression directives honest so the codebase does
// not re-accumulate undocumented or dead disables.
//
//   require-description — every `oxlint-disable` directive must
//     explain itself, either with an inline
//     `-- <reason>` trailer or a comment on the line directly above
//     (the `// SAFETY:` convention used for `as` casts). Catches bare
//     directives that silence a rule with no rationale.
//
//   no-foreign-directive — bans `biome-ignore` / `oxfmt-ignore`
//     comments. The toolchain is oxlint + bun fmt; neither biome nor
//     oxfmt runs, so their directives are dead. bun fmt honours
//     `prettier-ignore`. Also bans the
//     `eslint-disable` / `eslint-enable` spelling: oxlint honours it as
//     an alias, but one directive with one spelling keeps every
//     suppression findable with a single search.
//
//   no-unwaivable-suppression — rejects a directive that names a rule in
//     UNWAIVABLE_RULES. These rules have no legitimate exception: the markup
//     they reject is always rewritable, so a waiver is a defect with a
//     comment on it. A directive with no rule list is
//     unicorn/no-abusive-eslint-disable's. Enabled for the surfaces that
//     render through @stll/ui; the regression fixtures still suppress these
//     rules on purpose.
//
// `@ts-ignore` / `@ts-expect-error` hygiene is enforced separately by
// the native `typescript/ban-ts-comment` rule in oxlint.config.ts.
//
// Flagged:
//   // oxlint-disable-next-line no-console
//   /* oxlint-disable typescript/no-unnecessary-condition */
//   // biome-ignore lint/a11y/noStaticElementInteractions: ...
//   // eslint-disable-next-line no-console -- dev-only CLI output
// Allowed:
//   // oxlint-disable-next-line no-console -- dev-only CLI output
//   // SAFETY: url validated as http/https
//   // oxlint-disable-next-line typescript/no-unsafe-type-assertion

import { eslintCompatPlugin } from "@oxlint/plugins";

const DISABLE_RE = /\b(?:eslint|oxlint)-disable(?:-next-line|-line)?\b/u;
const ENABLE_RE = /\b(?:eslint|oxlint)-enable\b/u;
const INLINE_DESCRIPTION_RE = /--\s*\S/u;
const FOREIGN_RE = /\b(?:biome-ignore|oxfmt-ignore)\b/u;
// Anchored at the comment start, where oxlint reads a directive, so prose
// that mentions the spelling mid-sentence stays allowed.
const LEGACY_SPELLING_RE = /^\s*(eslint-(?:disable|enable))\b/u;

// Rules no directive may silence, each with the reason a waiver is never
// right. One list: extend it here, not with per-file configuration.
export const UNWAIVABLE_RULES = {
  "no-native-ui/no-native-button":
    "a control that is not a Button (a role=button row, a hand-rolled " +
    "button) loses the keyboard, focus and disabled behaviour Button owns; " +
    "put a Button inside the row instead",
  "no-nested-interactive/no-nested-interactive":
    "a control inside a control is one target to assistive technology and " +
    "one press reaches both; render them as siblings",
};

const DIRECTIVE_RE =
  /^\s*(?:oxlint|eslint)-disable(?:-next-line|-line)?(?=\s|$)/u;

/**
 * The rules a comment's disable directive names, across every line of a
 * block comment, up to its `--` description; none when it is not one.
 */
export const directiveRuleIds = (commentText: string): string[] => {
  const directive = DIRECTIVE_RE.exec(commentText);
  if (directive === null) {
    return [];
  }
  const start = directive[0].length;
  const trailer = commentText.indexOf("--", start);
  return [
    ...commentText
      .slice(start, trailer === -1 ? undefined : trailer)
      .matchAll(/[^\s,*]+/gu),
  ].map((match) => match[0]);
};

const isComment = (value) =>
  typeof value === "object" &&
  value !== null &&
  typeof value.value === "string" &&
  typeof value.loc === "object" &&
  value.loc !== null;

const isDirective = (text) => DISABLE_RE.test(text) || ENABLE_RE.test(text);

const collectComments = (node) =>
  node && "comments" in node && Array.isArray(node.comments)
    ? node.comments.filter(isComment)
    : [];

export default eslintCompatPlugin({
  meta: { name: "suppression-hygiene" },
  rules: {
    "canonical-rule-id": {
      meta: {
        type: "problem",
        fixable: "code",
        messages: {
          noncanonical:
            "Use the configured rule ID `{{canonical}}` instead of `{{rule}}`.",
          unknown: "Suppression names an unregistered rule ID `{{rule}}`.",
        },
      },
      createOnce(context) {
        return {
          Program() {
            const aliases =
              context.settings["stella/canonical-disable-rule-ids"];
            for (const comment of context.sourceCode.getAllComments()) {
              const directive =
                /^\s*(?:oxlint|eslint)-(?:disable(?:-next-line|-line)?|enable)(?=\s|$)/u.exec(
                  comment.value,
                );
              if (directive === null) {
                continue;
              }
              const start = directive[0].length;
              const trailer = comment.value.indexOf("--", start);
              const rules = comment.value.slice(
                start,
                trailer === -1 ? undefined : trailer,
              );
              for (const match of rules.matchAll(/[^\s,]+/gu)) {
                const rule = match[0];
                const canonical =
                  typeof aliases === "object" &&
                  aliases !== null &&
                  Object.hasOwn(aliases, rule)
                    ? Reflect.get(aliases, rule)
                    : undefined;
                if (typeof canonical !== "string") {
                  context.report({
                    node: comment,
                    messageId: "unknown",
                    data: { rule },
                  });
                  continue;
                }
                if (canonical === rule) {
                  continue;
                }
                const offset = comment.range[0] + 2 + start + match.index;
                context.report({
                  node: comment,
                  messageId: "noncanonical",
                  data: { rule, canonical },
                  fix: (fixer) =>
                    fixer.replaceTextRange(
                      [offset, offset + rule.length],
                      canonical,
                    ),
                });
              }
            }
          },
        };
      },
    },
    "require-description": {
      meta: {
        type: "suggestion",
        messages: {
          requireDescription:
            "Suppression directive needs a reason: add a `-- <why>` trailer, " +
            "or a comment on the line directly above explaining why the rule " +
            "is suppressed here.",
        },
      },
      createOnce(context) {
        return {
          Program(node) {
            const comments = collectComments(node);
            for (const comment of comments) {
              if (!DISABLE_RE.test(comment.value)) {
                continue;
              }
              if (INLINE_DESCRIPTION_RE.test(comment.value)) {
                continue;
              }
              const lineAbove = comment.loc.start.line - 1;
              const documentedAbove = comments.some(
                (other) =>
                  other !== comment &&
                  !isDirective(other.value) &&
                  other.loc.end.line === lineAbove,
              );
              if (documentedAbove) {
                continue;
              }
              context.report({
                node: comment,
                messageId: "requireDescription",
              });
            }
          },
        };
      },
    },
    "no-foreign-directive": {
      meta: {
        type: "problem",
        messages: {
          noForeignDirective:
            "`{{kind}}` is not honoured by this toolchain (oxlint + bun fmt). " +
            "Remove it; use an oxlint disable directive or `prettier-ignore`.",
          legacySpelling:
            "Write `{{kind}}` with the `oxlint-` prefix; the `eslint-` " +
            "spelling is a legacy alias.",
        },
      },
      createOnce(context) {
        return {
          Program(node) {
            for (const comment of collectComments(node)) {
              const match = FOREIGN_RE.exec(comment.value);
              if (match) {
                context.report({
                  node: comment,
                  messageId: "noForeignDirective",
                  data: { kind: match[0] },
                });
                continue;
              }
              const legacy = LEGACY_SPELLING_RE.exec(comment.value);
              const kind = legacy?.[1];
              if (kind !== undefined) {
                context.report({
                  node: comment,
                  messageId: "legacySpelling",
                  data: { kind },
                });
              }
            }
          },
        };
      },
    },
    "no-unwaivable-suppression": {
      meta: {
        type: "problem",
        messages: {
          unwaivable:
            "`{{rule}}` cannot be suppressed: {{reason}}. Fix the markup and " +
            "drop the directive.",
        },
      },
      createOnce(context) {
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              for (const rule of directiveRuleIds(comment.value)) {
                if (Object.hasOwn(UNWAIVABLE_RULES, rule)) {
                  context.report({
                    node: comment,
                    messageId: "unwaivable",
                    data: { rule, reason: Reflect.get(UNWAIVABLE_RULES, rule) },
                  });
                }
              }
            }
          },
        };
      },
    },
  },
});
