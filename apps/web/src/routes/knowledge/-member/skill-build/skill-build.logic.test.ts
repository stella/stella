import { describe, expect, test } from "bun:test";

import type {
  SkillBuildCheck,
  SkillBuildFolderEntry,
  SkillBuildSource,
} from "@stll/api-contract/skill-build";
import { skillBuildSourceKey } from "@stll/api-contract/skill-build";

import {
  changesOfEdit,
  countFiles,
  countSources,
  missingSourceReason,
  skillCountryOptions,
  skillFileNodes,
  sourcesInGroup,
  summarizeChecks,
} from "./skill-build.logic";

const countries = (keep: string | null = null) =>
  skillCountryOptions({
    countryLabel: (code) => `name-${code}`,
    euLabel: "European Union",
    isEuMember: (code) => code === "CZ",
    keep,
    locale: "en",
    practiceJurisdictions: ["CZ"],
    withEuLaw: (country) => `${country} + EU`,
  });

describe("countries", () => {
  test("where the organization practises comes first, a member state with the EU", () => {
    expect(countries().at(0)).toEqual({ code: "CZE", label: "name-CZ + EU" });
  });

  test("each country is offered once, the EU among them", () => {
    const codes = countries().map(({ code }) => code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes).toContain("EU");
  });

  test("a stored country outside the offered ones stays selectable", () => {
    expect(countries().some(({ code }) => code === "NZL")).toBe(false);
    expect(countries("NZL").some(({ code }) => code === "NZL")).toBe(true);
  });
});

const FOLDERS: SkillBuildFolderEntry[] = [
  { type: "file", path: "SKILL.md", note: null },
  { type: "folder", path: "references/defence", note: "Defences" },
  { type: "file", path: "references/defence/traps.md", note: null },
  { type: "file", path: "references/defence/case-law.md", note: null },
  { type: "file", path: "references/filings/reply.md", note: null },
];

describe("files", () => {
  test("folders are made for files that name them, and the entry file is left out", () => {
    const nodes = skillFileNodes(FOLDERS, "en");
    expect(nodes.map(({ name }) => name)).toEqual(["references"]);
    const references = nodes[0];
    expect(references?.children?.map(({ name }) => name)).toEqual([
      "defence",
      "filings",
    ]);
    expect(references && countFiles(references)).toBe(3);
  });

  test("a rename or move goes to the server while its file is still there", () => {
    const edit = {
      type: "relocate",
      from: "references/defence",
      to: "references/answers",
    } as const;
    expect(changesOfEdit({ folders: FOLDERS, sources: [] }, edit)).toEqual({
      relocation: { from: "references/defence", to: "references/answers" },
    });
    expect(changesOfEdit({ folders: [], sources: [] }, edit)).toBeNull();
    expect(changesOfEdit(null, edit)).toBeNull();
  });
});

const common = { lawAsOf: null, note: null };
const STATUTE: SkillBuildSource = {
  kind: "statute",
  title: "Civil Code",
  reference: { type: "eli", eli: "/eli/cz/sb/2012/89" },
  ...common,
};
const WANTED: SkillBuildSource = {
  kind: "book",
  title: "Civil procedure commentary",
  reference: { type: "wanted" },
  ...common,
};
const CHECKLIST: SkillBuildSource = {
  kind: "extra",
  title: "Checklist",
  reference: { type: "file", path: "checklist.docx" },
  ...common,
};

describe("sources", () => {
  test("a book still to be added is listed and not counted", () => {
    const sources = [STATUTE, WANTED, CHECKLIST];
    expect(countSources(sources)).toBe(2);
    expect(sourcesInGroup(sources, "books")).toEqual([WANTED]);
  });

  test("one that is not at hand says why, whatever its note", () => {
    const outside: SkillBuildSource = {
      kind: "case_law",
      title: "Decision",
      lawAsOf: null,
      note: "Late payment",
      reference: { type: "external", reference: "court website" },
    };
    expect(missingSourceReason(outside)).toBe("outside_stella");
    expect(missingSourceReason(WANTED)).toBe("not_in_library");
    expect(missingSourceReason(STATUTE)).toBeNull();
    expect(missingSourceReason(CHECKLIST)).toBeNull();
  });

  test("removing one keeps what was added meanwhile", () => {
    const edit = {
      type: "remove_source",
      key: skillBuildSourceKey(CHECKLIST),
    } as const;
    expect(
      changesOfEdit(
        { folders: [], sources: [CHECKLIST, STATUTE, WANTED] },
        edit,
      ),
    ).toEqual({ sources: [STATUTE, WANTED] });
    expect(changesOfEdit({ folders: [], sources: [STATUTE] }, edit)).toBeNull();
  });
});

const check = (
  path: string,
  state: "checked" | "unverified",
): SkillBuildCheck => ({ path, state, citation: "Section 2079" });

describe("checks", () => {
  test("are counted by folder, a corrected citation as checked too", () => {
    const summary = summarizeChecks(
      [
        check("references/defence/traps.md", "checked"),
        check("references/defence/case-law.md", "unverified"),
        {
          path: "references/filings",
          state: "corrected",
          citation: "Section 14",
          before: "within 14 days",
          after: "within 15 days",
        },
        check("SKILL.md", "checked"),
      ],
      "en",
    );
    expect(summary.folders).toEqual([
      { folder: "defence", checked: 1, corrected: 0, unverified: 1 },
      { folder: "filings", checked: 1, corrected: 1, unverified: 0 },
      { folder: "SKILL.md", checked: 1, corrected: 0, unverified: 0 },
    ]);
    expect(summary).toMatchObject({ checked: 3, total: 4 });
    expect(summary.unverified).toMatchObject([
      { path: "references/defence/case-law.md", citation: "Section 2079" },
    ]);
    expect(summary.corrected).toHaveLength(1);
  });
});
