import { expect, test } from "bun:test";
import path from "node:path";

import { SOURCE_TREE_SCAN_TIMEOUT_MS } from "@stll/scripts/src/source-file-index";
import type { JSXOpeningElement, Node } from "@stll/scripts/src/syntax-tree";
import { parseSource, walk } from "@stll/scripts/src/syntax-tree";

import {
  SETTINGS_ELSEWHERE,
  SETTINGS_MENU,
} from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";
import type { SettingsFind } from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";

/*
 * The search knows a setting only by the settings map. This reads every title
 * the settings pages give a section, a row or a tab, and asks the map for it,
 * so a setting added to a page is added to the search.
 */

/** Titles the map leaves out, under the reason why. */
const NOT_A_SETTING = {
  "filled with the app's name; the app names are indexed": [
    "settings.connections.accessTitle",
  ],
  "a heading over settings that have their own names": [
    "chat.nextSteps",
    "settings.account.security.yourData",
    "settings.organization.aiPage.behaviour",
    "settings.organization.legalPractice",
  ],
  "a notice, or how things stand": [
    "common.loadFailed",
    "common.none",
    "settings.account.security.reviewSignedOutTitle",
    "settings.account.security.reviewTitle",
    "settings.organization.documentTypes.empty",
    "settings.organization.pendingInvitations",
    "settings.organization.sso.overview.stepDone",
    "settings.organization.twoFactor.notSetUpTitle",
    "settings.organization.twoFactor.notSetUpTooMany",
  ],
  "what its page is for, found by the page's name": [
    "settings.organization.sso.active.connectionsTitle",
    "settings.organization.sso.active.requirementTitle",
    "settings.organization.sso.overview.testTitle",
    "settings.organization.twoFactor.require",
    "settings.organization.usagePacksTitle",
    "settings.organization.usagePlansTitle",
    "sharepoint.admin.accessPolicy.title",
    "sharepoint.admin.fileWrite.title",
    "sharepoint.admin.toggleLabel",
  ],
  "a part of a setting the map has": [
    "billing.numberSeries.issueDate",
    "common.custom",
    "common.download",
    "contacts.communication.dataBoxPlaceholder",
    "organization.matterNumber.nextPreview",
    "settings.account.signInMethods.emailCode",
    "settings.organization.autoConnect.listTitle",
    "settings.organization.autoConnect.tenantId",
    "settings.organization.billingDrafts.files",
    "settings.organization.billingDrafts.ledes",
    "settings.organization.billingDrafts.toggle",
  ],
} as const satisfies Record<string, readonly string[]>;

const SETTINGS_ROUTES = path.resolve(import.meta.dir, "../..");

/** Elements whose text is the setting's name; every other one says it in a
 *  `title`. */
const NAMED_BY_THEIR_TEXT = new Set(["TabsTab", "ListGroupTitle"]);
const MESSAGE_KEY = /^[a-z]\w*(?:\.\w+)+$/iu;

/** A question asked before a change, or a number beside a name: no setting. */
const NAMES_NOTHING = /(?:Dialog|Confirm|Count)$/u;

const elementName = ({ name }: JSXOpeningElement): string =>
  name.type === "JSXIdentifier" ? name.name : "";

const messageKeysIn = (node: Node): string[] => {
  const keys: string[] = [];
  walk(node, (child) => {
    // The outer walk reads this component's title separately. Its detail
    // describes the setting, while its children still name it in the row.
    if (
      child.type === "JSXOpeningElement" &&
      elementName(child) === "DottedDetail"
    ) {
      return "skip-children";
    }
    if (
      child.type === "JSXElement" &&
      NAMES_NOTHING.test(elementName(child.openingElement))
    ) {
      return "skip-children";
    }
    if (
      child.type === "Literal" &&
      typeof child.value === "string" &&
      MESSAGE_KEY.test(child.value)
    ) {
      keys.push(child.value);
    }
    return undefined;
  });
  return keys;
};

const titleKeysIn = (fileName: string, source: string): string[] => {
  const keys: string[] = [];
  walk(parseSource(fileName, source).program, (node) => {
    if (node.type !== "JSXElement") {
      return;
    }
    const name = elementName(node.openingElement);
    if (NAMED_BY_THEIR_TEXT.has(name)) {
      keys.push(
        ...node.children
          .filter(({ type }) => type === "JSXExpressionContainer")
          .flatMap(messageKeysIn),
      );
    }
    if (NAMES_NOTHING.test(name)) {
      return;
    }
    for (const attribute of node.openingElement.attributes) {
      if (
        attribute.type === "JSXAttribute" &&
        attribute.name.name === "title"
      ) {
        keys.push(...messageKeysIn(attribute));
      }
    }
  });
  return keys;
};

const titlesOnThePages = async (): Promise<ReadonlySet<string>> => {
  const titles = new Set<string>();
  for await (const file of new Bun.Glob("**/*.tsx").scan(SETTINGS_ROUTES)) {
    if (!file.includes(".test.")) {
      const source = await Bun.file(path.join(SETTINGS_ROUTES, file)).text();
      for (const key of titleKeysIn(file, source)) {
        titles.add(key);
      }
    }
  }
  return titles;
};

/** Every name the map has for a page, a section of pages or a setting. */
const namesInTheMap = (): ReadonlySet<string> => {
  const names = new Set<string>(
    SETTINGS_ELSEWHERE.map(({ labelKey }) => labelKey),
  );
  const addPage = (page: {
    labelKey: string;
    finds: readonly SettingsFind[];
  }) => {
    names.add(page.labelKey);
    for (const { labelKey, shownAs, words = [] } of page.finds) {
      names.add(labelKey);
      for (const word of [shownAs, ...words]) {
        if (word !== undefined) {
          names.add(word);
        }
      }
    }
  };
  for (const entry of SETTINGS_MENU.flatMap(({ entries }) => [...entries])) {
    if (entry.type === "page") {
      addPage(entry);
      if ("detail" in entry) {
        addPage(entry.detail);
      }
      continue;
    }
    names.add(entry.labelKey);
    for (const { labelKey, pages } of entry.sections) {
      names.add(labelKey);
      for (const page of pages) {
        addPage(page);
      }
    }
  }
  return names;
};

// timeout: reads and parses every settings page.
test(
  "the search knows every setting the pages show",
  async () => {
    const known = namesInTheMap();
    const titles = await titlesOnThePages();
    expect(titles.size).toBeGreaterThan(known.size / 2);
    const unknown = [...titles].filter((title) => !known.has(title));
    // Sorted both ways, so a reason nothing needs any more goes as well.
    expect(unknown.toSorted()).toEqual(
      Object.values(NOT_A_SETTING).flat().toSorted(),
    );
  },
  SOURCE_TREE_SCAN_TIMEOUT_MS,
);

test("a title is read from an attribute, a condition and a tab's text", () => {
  expect(
    titleKeysIn(
      "page.tsx",
      `const Page = () => (<>
        <SettingsRow title={t("a.row")} />
        <Shell title={open ? t("a.one") : label("a.other")} />
        <ListGroupTitle>
          {t("a.list")}
          {many && <ListGroupCount count={t("a.count")} />}
        </ListGroupTitle>
        <p>{t("a.text")}</p>
        <ConfirmDialog title={t("a.question")} />
        <DestructiveConfirm title={t("a.warning")} />
      </>);`,
    ),
  ).toEqual(["a.row", "a.one", "a.other", "a.list"]);
});

test("a dotted setting has a name and a help text, only the name goes in the map", () => {
  expect(
    titleKeysIn(
      "page.tsx",
      `const Page = () => (
        <SettingsRow title={
          <DottedDetail title={t("a.title")} detail={t("a.help")}>
            {t("a.label")}
          </DottedDetail>
        } />
      );`,
    ).toSorted(),
  ).toEqual(["a.label", "a.title"]);
});
