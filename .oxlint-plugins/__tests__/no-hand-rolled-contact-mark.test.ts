import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "no-hand-rolled-contact-mark";
const WEB = { sourcePath: "apps/web/src/components/example.tsx" };

test("rejects a glyph chosen on the contact type", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        "export const Mark = ({ contact }) =>",
        '  contact.type === "person" ? (',
        '    <UserIcon className="size-4" />',
        "  ) : (",
        '    <BuildingIcon className="size-4" />',
        "  );",
      ].join("\n"),
      WEB,
    ),
  ).toEqual([2]);
});

test("rejects wrapped glyphs and the inverted comparison", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        "export const Mark = ({ type }) =>",
        '  type !== "organization" ? (',
        "    <span><UserIcon /></span>",
        "  ) : (",
        "    <span><Building2Icon /></span>",
        "  );",
      ].join("\n"),
      { sourcePath: "apps/mobile/src/components/example.tsx" },
    ),
  ).toEqual([2]);
});

test("rejects a glyph component chosen on the contact type", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        "export const Mark = ({ contact }) => {",
        '  const Glyph = contact.type === "person" ? UserIcon : BuildingIcon;',
        "  return <Glyph />;",
        "};",
      ].join("\n"),
      WEB,
    ),
  ).toEqual([2]);
});

test("rejects a glyph chosen in a switch on the contact type", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        "export const Mark = ({ contact }) => {",
        "  switch (contact.type) {",
        '    case "person":',
        "      return <UserIcon />;",
        '    case "organization":',
        "      return <BuildingIcon />;",
        "  }",
        "};",
      ].join("\n"),
      WEB,
    ),
  ).toEqual([2]);
});

test("leaves a switch alone when one branch draws both glyphs", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        "export const Panel = ({ panel }) => {",
        "  switch (panel) {",
        '    case "person":',
        "      return <Details />;",
        '    case "both":',
        "      return <><UserIcon /><BuildingIcon /></>;",
        "  }",
        "};",
      ].join("\n"),
      WEB,
    ),
  ).toEqual([]);
});

test("accepts the shared mark and a type chooser", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        "export const Row = ({ contact, type, t }) => (",
        "  <>",
        "    <ContactMark name={contact.displayName} type={contact.type} />",
        "    <Button><UserIcon />{t('person')}</Button>",
        "    <Button><BuildingIcon />{t('organization')}</Button>",
        '    {type === "person" ? t("person") : t("organization")}',
        "  </>",
        ");",
      ].join("\n"),
      WEB,
    ),
  ).toEqual([]);
});

test("leaves other conditionals over the same glyphs alone", async () => {
  expect(
    await lintSingleRule(
      RULE,
      "export const Mark = ({ shared }) => shared ? <BuildingIcon /> : <UserIcon />;",
      WEB,
    ),
  ).toEqual([]);
});

test("applies only to app surfaces", async () => {
  expect(
    await lintSingleRule(
      RULE,
      'export const Mark = ({ type }) => type === "person" ? <UserIcon /> : <BuildingIcon />;',
      { sourcePath: "packages/ui/src/example.tsx" },
    ),
  ).toEqual([]);
});
