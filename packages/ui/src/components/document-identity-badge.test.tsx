import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { InspectorEntityTab } from "../inspector/entity-tab";
import {
  DocumentIdentityBadge,
  DocumentRailReference,
} from "./document-identity-badge";
import {
  caseNumberIdentityLabels,
  statuteIdentityLabels,
} from "./document-identity-badge.logic";
import type { DocumentIdentity } from "./document-identity-badge.logic";

const markup = (identity: DocumentIdentity) =>
  renderToStaticMarkup(<DocumentIdentityBadge identity={identity} />);

const STATUTE = {
  kind: "statute",
  number: "172",
  year: "2026",
} as const satisfies DocumentIdentity;

describe("document identity badge", () => {
  test("statutes keep both width-dependent forms of their own identity", () => {
    expect(statuteIdentityLabels(STATUTE)).toEqual({
      short: "172/26",
      long: "172/2026",
    });
    expect(markup(STATUTE)).toContain(">172/26</bdi>");
    expect(markup(STATUTE)).toContain(">172/2026</bdi>");
    expect(markup(STATUTE)).not.toContain("<svg");
  });

  test.each([
    [STATUTE, "172/2026"],
    [
      { kind: "caseNumber", caseNumber: "25 Cdo 1234/2019" },
      "25 Cdo 1234/2019",
    ],
  ] as const)(
    "%j is named by its full label whichever form the slot shows",
    (identity, long) => {
      const opening =
        /<span[^>]*data-slot="document-identity-badge"[^>]*>/u.exec(
          markup(identity),
        )?.[0];

      expect(opening).toContain('role="img"');
      expect(opening).toContain(`aria-label="${long}"`);
    },
  );

  test.each([
    [{ kind: "statute", number: "172", year: null }, "172"],
    [{ kind: "statute", number: null, year: "2026" }, "2026"],
  ] as const)("retains partial statute identity %j", (identity, label) => {
    expect(markup(identity)).toContain(`>${label}</bdi>`);
    expect(markup(identity)).not.toContain("<svg");
  });

  test.each(["NS", "ÚS", "NSS", "CJEU", "Kúria", "SCOTUS"])(
    "decisions reuse the court chip for %s",
    (courtAbbreviation) => {
      const result = markup({
        kind: "decision",
        courtAbbreviation,
        courtTier: "constitutional",
      });
      expect(result).toContain('data-slot="court-badge"');
      expect(result).toContain(`>${courtAbbreviation}</span>`);
      expect(result).toContain("border-foreground");
      expect(result).not.toContain("<svg");
    },
  );

  test.each([
    { kind: "unknown" },
    { kind: "decision", courtAbbreviation: null },
    { kind: "decision", courtAbbreviation: "  " },
    { kind: "statute", number: null, year: null },
    { kind: "caseNumber", caseNumber: null },
    { kind: "caseNumber", caseNumber: "  " },
  ] as const)(
    "uses a generic document mark only without known identity: %j",
    (identity) => {
      const result = markup(identity);
      expect(result).toContain("<svg");
      expect(result).toContain('data-kind="unknown"');
      expect(result).not.toContain('data-slot="court-badge"');
    },
  );

  test.each([
    ["C-359/25", "C-359/25", "C-359/25"],
    ["T-33/03", "T-33/03", "T-33/03"],
    ["25 Cdo 1234/2019", "25 Cdo 1234/19", "25 Cdo 1234/2019"],
    ["Pl. ÚS  19/2008", "Pl. ÚS 19/08", "Pl. ÚS 19/2008"],
    ["2 BvR 1/04", "2 BvR 1/04", "2 BvR 1/04"],
  ] as const)(
    "a case number %j keeps a short and a full form",
    (caseNumber, short, long) => {
      expect(
        caseNumberIdentityLabels({ kind: "caseNumber", caseNumber }),
      ).toEqual({ short, long });
      const result = markup({ kind: "caseNumber", caseNumber });
      expect(result).toContain('data-kind="caseNumber"');
      expect(result).toContain(`>${short}</bdi>`);
      expect(result).toContain(`>${long}</bdi>`);
      expect(result).not.toContain('data-slot="court-badge"');
    },
  );

  test.each([true, false])(
    "the rail preserves the same identity when active=%s",
    (active) => {
      const result = renderToStaticMarkup(
        <InspectorEntityTab
          active={active}
          label="172/2026 Sb., zákon"
          inactiveIcon="legible"
          icon={<DocumentIdentityBadge identity={STATUTE} />}
        />,
      );
      expect(result).toContain('data-kind="statute"');
      expect(result).toContain("172/26");
      expect(result).not.toContain("opacity-70");
    },
  );
});

test.each([
  ["ÚOHS-R0159/2026/VZ", "ÚOHS", "R0159/26"],
  ["ÚOHS-S0324/2026/VZ", "ÚOHS", "S0324/26"],
  ["25 Cdo 1234/2019", "25 Cdo", "1234/19"],
  ["I. ÚS 1684/24", "I. ÚS", "1684/24"],
  ["2 BvR 1/04", "2 BvR", "1/04"],
  ["C-359/25", "", "C-359/25"],
  ["2026 UKSC 12", "", "2026 UKSC 12"],
])(
  "a rail tab separates the identifying part of %s",
  (caseNumber, caption, number) => {
    const result = renderToStaticMarkup(
      <DocumentRailReference identity={{ kind: "caseNumber", caseNumber }} />,
    );
    expect(result).toContain(`aria-label="${caseNumber}"`);
    if (caption) {
      expect(result).toContain(`>${caption}</bdi>`);
    }
    expect(result).toContain(`>${number}</bdi>`);
  },
);
