import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import type { Element, Root } from "hast";

import {
  CITATION_ABSORBED_COURT_PROPERTY,
  CITATION_LEAD_IN_PROPERTY,
  rehypeCitationLeadIn,
} from "@/components/chat/rehype-citation-lead-in";

const paragraphWithLink = ({
  before,
  href,
  label,
  after,
}: {
  before: string;
  href: string;
  label: string;
  after?: string;
}): Root => ({
  type: "root",
  children: [
    {
      type: "element",
      tagName: "p",
      properties: {},
      children: [
        { type: "text", value: before },
        {
          type: "element",
          tagName: "a",
          properties: { href },
          children: [{ type: "text", value: label }],
        },
        ...(after === undefined
          ? []
          : [{ type: "text" as const, value: after }]),
      ],
    },
  ],
});

const transform = (tree: Root): Root => {
  rehypeCitationLeadIn()(tree);
  return tree;
};

const firstLink = (tree: Root): Element => {
  const walk = (node: Root | Element): Element | undefined => {
    for (const child of node.children) {
      if (child.type !== "element") {
        continue;
      }
      if (child.tagName === "a") {
        return child;
      }
      const nested = walk(child);
      if (nested !== undefined) {
        return nested;
      }
    }
    return undefined;
  };
  const found = walk(tree);
  if (found === undefined) {
    return panic("Expected a link in transformed HAST tree");
  }
  return found;
};

const paragraphTextBeforeLink = (tree: Root): string => {
  const paragraph = tree.children.find(
    (child): child is Element =>
      child.type === "element" && child.tagName === "p",
  );
  if (paragraph === undefined) {
    return "";
  }
  let text = "";
  for (const child of paragraph.children) {
    if (child.type === "element" && child.tagName === "a") {
      break;
    }
    if (child.type === "text") {
      text += child.value;
    }
  }
  return text;
};

describe("rehypeCitationLeadIn", () => {
  test("absorbs a bare trailing court abbreviation before a citation link", () => {
    for (const [abbr, docket] of [
      ["NS", "25 Cdo 3528/2016"],
      ["NSS", "4 As 12/2020"],
      ["ÚS", "I. ÚS 1439/26"],
    ] as const) {
      const tree = transform(
        paragraphWithLink({
          before: `Podle ${abbr} `,
          href: `/law/cze/cases/court/${docket}`,
          label: docket,
        }),
      );
      const link = firstLink(tree);
      expect(paragraphTextBeforeLink(tree)).toBe("Podle ");
      expect(link.properties[CITATION_ABSORBED_COURT_PROPERTY]).toBe(abbr);
      expect(link.properties[CITATION_LEAD_IN_PROPERTY]).toBe("Podle ");
    }
  });

  test("absorbs a bare abbreviation right after an opening parenthesis", () => {
    const tree = transform(
      paragraphWithLink({
        before: "(NS ",
        href: "/law/cze/cases/ns/1",
        label: "25 Cdo 3528/2016",
        after: ")",
      }),
    );
    const link = firstLink(tree);
    expect(paragraphTextBeforeLink(tree)).toBe("(");
    expect(link.properties[CITATION_ABSORBED_COURT_PROPERTY]).toBe("NS");
  });

  test("keeps full court names in prose without absorbing them", () => {
    const tree = transform(
      paragraphWithLink({
        before: "Nejvyšší soud v rozsudku ",
        href: "/law/cze/cases/ns/1",
        label: "25 Cdo 3528/2016",
      }),
    );
    const link = firstLink(tree);
    expect(paragraphTextBeforeLink(tree)).toBe("Nejvyšší soud v rozsudku ");
    expect(link.properties[CITATION_ABSORBED_COURT_PROPERTY]).toBeUndefined();
    expect(link.properties[CITATION_LEAD_IN_PROPERTY]).toBe(
      "Nejvyšší soud v rozsudku ",
    );
  });

  test("does not absorb parenthetical abbreviations or lowercase words", () => {
    const parenthetical = transform(
      paragraphWithLink({
        before: "Nejvyšší soud (NS) ",
        href: "/law/cze/cases/ns/1",
        label: "25 Cdo 3528/2016",
      }),
    );
    expect(paragraphTextBeforeLink(parenthetical)).toBe("Nejvyšší soud (NS) ");
    expect(
      firstLink(parenthetical).properties[CITATION_ABSORBED_COURT_PROPERTY],
    ).toBeUndefined();

    const lowercase = transform(
      paragraphWithLink({
        before: "Takto sa ",
        href: "/law/svk/cases/ns/1",
        label: "1 Cdo 1/2020",
      }),
    );
    expect(paragraphTextBeforeLink(lowercase)).toBe("Takto sa ");
    expect(
      firstLink(lowercase).properties[CITATION_ABSORBED_COURT_PROPERTY],
    ).toBeUndefined();
  });
});
