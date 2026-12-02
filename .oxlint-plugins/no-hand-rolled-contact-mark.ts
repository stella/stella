import { eslintCompatPlugin } from "@oxlint/plugins";
// A contact is marked by ContactMark from `@stll/ui/contact-mark`: initials on
// a neutral tile, a circle for a person and a rounded square for an
// organization. Seven surfaces (the contacts list, the contact header, both
// contact pickers, the chosen client, a matter's client and its parties) each
// chose between a person glyph and a building glyph on the contact's type, in
// three sizes, so the same contact looked different from one surface to the
// next.
//
// The rule reports a conditional on a contact type literal whose two branches
// draw the person glyph and the building glyph. A type chooser (one button per
// type, each with its own glyph) is not a conditional on the type and stays
// valid.

import {
  elementName,
  everyNode,
  filenameForContext,
  isAstNode,
  staticStringValue,
} from "./utils.ts";

const CONTACT_TYPES: ReadonlySet<string> = new Set(["person", "organization"]);
const PERSON_GLYPHS: ReadonlySet<string> = new Set([
  "UserIcon",
  "UserRoundIcon",
]);
const ORGANIZATION_GLYPHS: ReadonlySet<string> = new Set([
  "BuildingIcon",
  "Building2Icon",
]);
const EQUALITY_OPERATORS: ReadonlySet<string> = new Set(["===", "!=="]);

const FIXTURE =
  ".oxlint-plugins/__fixtures__/no-hand-rolled-contact-mark.fixture.tsx";

const comparesContactType = (test: unknown): boolean => {
  if (
    !isAstNode(test) ||
    test.type !== "BinaryExpression" ||
    typeof test.operator !== "string" ||
    !EQUALITY_OPERATORS.has(test.operator)
  ) {
    return false;
  }
  return [test.left, test.right].some((side) => {
    const value = staticStringValue(side);
    return value !== null && CONTACT_TYPES.has(value);
  });
};

const draws = (branch: unknown, glyphs: ReadonlySet<string>): boolean =>
  everyNode(branch).some((node) => {
    // An element, or the component itself picked for a later `<Glyph />`.
    const name =
      elementName(node) ??
      (node.type === "Identifier" && typeof node.name === "string"
        ? node.name
        : null);
    return name !== null && glyphs.has(name);
  });

export default eslintCompatPlugin({
  meta: { name: "no-hand-rolled-contact-mark" },
  rules: {
    "no-hand-rolled-contact-mark": {
      meta: {
        type: "problem",
        messages: {
          handRolled:
            "Do not choose a person or building glyph on a contact's type. " +
            "Render <ContactMark type={...} name={...} /> from " +
            "'@stll/ui/contact-mark' instead.",
        },
      },
      createOnce(context) {
        return {
          before() {
            const filename = filenameForContext(context);
            return (
              filename.includes("apps/web/src/") ||
              filename.includes("apps/mobile/src/") ||
              filename.endsWith(FIXTURE)
            );
          },
          ConditionalExpression(node) {
            if (!comparesContactType(node.test)) {
              return;
            }
            const { consequent, alternate } = node;
            if (
              (draws(consequent, PERSON_GLYPHS) &&
                draws(alternate, ORGANIZATION_GLYPHS)) ||
              (draws(consequent, ORGANIZATION_GLYPHS) &&
                draws(alternate, PERSON_GLYPHS))
            ) {
              context.report({ node, messageId: "handRolled" });
            }
          },
          SwitchStatement(node) {
            const cases = Array.isArray(node.cases) ? node.cases : [];
            const onContactType = cases.some((branch) => {
              const value = isAstNode(branch)
                ? staticStringValue(branch.test)
                : null;
              return value !== null && CONTACT_TYPES.has(value);
            });
            // The glyphs must sit in different cases: one case that draws
            // both (a legend) is not a choice between them.
            const person = cases.filter((branch) =>
              draws(branch, PERSON_GLYPHS),
            );
            const organization = cases.filter((branch) =>
              draws(branch, ORGANIZATION_GLYPHS),
            );
            if (
              onContactType &&
              person.some((one) => organization.some((other) => other !== one))
            ) {
              context.report({ node, messageId: "handRolled" });
            }
          },
        };
      },
    },
  },
});
