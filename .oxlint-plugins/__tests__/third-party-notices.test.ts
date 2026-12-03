import { describe, expect, test } from "bun:test";
import path from "node:path";

import {
  checkThirdPartyNotices,
  commentGroups,
  filesystemRepository,
  findThirdPartyClaims,
  mayHoldProvenanceClaim,
  noticeFilesFor,
  type NoticeRepository,
  type PackageManifest,
} from "../third-party-notices";

const REPOSITORY_ROOT = path.resolve(import.meta.dir, "../..");

const projects = (text: string) =>
  findThirdPartyClaims(text).map(({ project }) => project);

type View = {
  manifests: readonly PackageManifest[];
  notices: Readonly<Record<string, string>>;
};

const repository = ({ manifests, notices }: View): NoticeRepository => ({
  packageOf: (file) =>
    manifests
      .filter(
        ({ directory }) => directory === "" || file.startsWith(`${directory}/`),
      )
      .toSorted((a, b) => b.directory.length - a.directory.length)
      .at(0) ?? null,
  read: (file) => notices[file] ?? null,
  list: (directory) =>
    Object.keys(notices)
      .filter((file) => {
        const parent = path.posix.dirname(file);
        return (parent === "." ? "" : parent) === directory;
      })
      .map((file) => path.posix.basename(file)),
});

const ROOT = { directory: "", published: false, files: null } as const;
const ENGINE = {
  directory: "packages/engine",
  published: false,
  files: null,
} as const;
const WIDGETS = {
  directory: "packages/widgets",
  published: true,
  files: ["dist", "README.md"],
} as const;

describe("provenance vocabulary", () => {
  test("every verb and noun form names its project", () => {
    expect(
      projects(
        [
          "Ported from alpha (MIT).",
          "Adapted from `beta` (BSD-3-Clause).",
          "Vendored from gamma 7.1.0 (MIT).",
          "Derived in part from delta, licensed under the MIT License.",
          "Transcribed verbatim from epsilon (Apache-2.0).",
          "Copied from zeta's `x.ts` (ISC).",
          "A TypeScript port of eta's runtime (MIT).",
        ].join("\n\n"),
      ),
    ).toEqual(["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta"]);
  });

  test("skips articles and licence adjectives before the name", () => {
    expect(
      projects(
        "Logic adapted from the MIT-licensed\n`@scope/compose-refs` (v1.1.2).",
      ),
    ).toEqual(["@scope/compose-refs"]);
  });

  test("a linked repository names a claim that only says upstream", () => {
    expect(
      projects(
        "Copied from upstream at a pinned commit:\nhttps://github.com/owner/kit-rs.",
      ),
    ).toEqual(["kit-rs"]);
    expect(projects("Adapted from https://github.com/owner/lint-kit")).toEqual([
      "lint-kit",
    ]);
  });

  test("each claim takes the link in its own sentence, or the paragraph's only link", () => {
    expect(
      projects(
        "Copied from upstream https://github.com/o/alpha. Copied from upstream https://github.com/o/beta.",
      ),
    ).toEqual(["alpha", "beta"]);
    expect(
      projects(
        "Copied from upstream.\nSee https://github.com/o/alpha and https://github.com/o/beta.",
      ),
    ).toEqual([null]);
  });

  test("a blank line ends a paragraph with either line ending", () => {
    for (const newline of ["\n", "\r\n"]) {
      expect(
        projects(
          `Derived from the stored row.${newline}${newline}Licence: MIT.`,
        ),
      ).toEqual([]);
    }
  });

  test("the file gate sees a claim wrapped across line comments", () => {
    expect(
      mayHoldProvenanceClaim(
        "// Reset-time derivation adapted\n// from t3code (MIT).",
      ),
    ).toBe(true);
    expect(mayHoldProvenanceClaim("// Nothing ported here.")).toBe(false);
  });

  test("a claim with no licence or code host link is not third-party", () => {
    expect(projects("The key is derived from the stored row.")).toEqual([]);
    expect(
      projects(
        "Derived from the register's code list (https://example.gov/list.xls).",
      ),
    ).toEqual([]);
  });

  test("design references are exempt", () => {
    expect(
      projects(
        [
          "Approach adapted from alpha (MIT): one session per process.",
          "The design follows beta (MIT).",
          "Batch sizing after gamma (MIT).",
          "Retries informed by delta (MIT), as delta does.",
        ].join(" "),
      ),
    ).toEqual([]);
  });

  test("a licence named before the verb still marks the claim", () => {
    expect(projects("MIT-licensed code ported from alpha.")).toEqual(["alpha"]);
  });

  test("a design word that is not the verb's subject does not exempt it", () => {
    expect(
      projects(
        "The pattern matching implementation was copied from alpha (MIT).",
      ),
    ).toEqual(["alpha"]);
    expect(projects("The retry pattern was adapted from beta (MIT).")).toEqual(
      [],
    );
  });

  test("a generic source with no link names no project", () => {
    expect(projects("Copied from upstream (MIT).")).toEqual([null]);
  });
});

describe("notice files", () => {
  test("a private package reaches the root notice, its own and adjacent ones", () => {
    const view = repository({
      manifests: [ROOT, ENGINE],
      notices: {
        NOTICE: "",
        "packages/engine/NOTICE": "",
        "packages/engine/src/stem.LICENSE": "",
        "packages/engine/src/other/x.LICENSE": "",
      },
    });
    expect(noticeFilesFor("packages/engine/src/stem.ts", view)).toEqual([
      "NOTICE",
      "packages/engine/NOTICE",
      "packages/engine/THIRD_PARTY_NOTICES",
      "packages/engine/src/stem.LICENSE",
    ]);
  });

  test("a published package counts only the notices it ships", () => {
    const view = repository({
      manifests: [ROOT, WIDGETS],
      notices: {
        NOTICE: "alpha",
        "packages/widgets/THIRD_PARTY_NOTICES": "alpha",
        "packages/widgets/src/picker.LICENSE": "alpha",
      },
    });
    const file = "packages/widgets/src/picker.tsx";
    expect(noticeFilesFor(file, view)).toEqual([]);
    expect(
      checkThirdPartyNotices(file, "Adapted from alpha (MIT).", view),
    ).toHaveLength(1);

    const shipping = repository({
      manifests: [ROOT, { ...WIDGETS, files: ["dist", "THIRD_PARTY_NOTICES"] }],
      notices: { "packages/widgets/THIRD_PARTY_NOTICES": "alpha" },
    });
    expect(
      checkThirdPartyNotices(file, "Adapted from alpha (MIT).", shipping),
    ).toEqual([]);
  });

  test("files globs follow npm: globstar spans zero directories", () => {
    const file = "packages/widgets/src/picker.tsx";
    const shipped = (files: readonly string[]) =>
      noticeFilesFor(
        file,
        repository({
          manifests: [ROOT, { ...WIDGETS, files }],
          notices: { "packages/widgets/src/picker.LICENSE": "alpha" },
        }),
      );
    expect(shipped(["**/NOTICE"])).toEqual(["packages/widgets/NOTICE"]);
    expect(shipped(["src/*.LICENSE"])).toEqual([
      "packages/widgets/src/picker.LICENSE",
    ]);
    expect(shipped(["src/*.ts"])).toEqual([]);
    expect(shipped(["src"])).toEqual(["packages/widgets/src/picker.LICENSE"]);
    expect(shipped(["src", "!src/picker.LICENSE"])).toEqual([]);
    expect(shipped(["!src/picker.LICENSE", "src"])).toEqual([
      "packages/widgets/src/picker.LICENSE",
    ]);
  });

  test("a scoped package name matches its bare name and case is ignored", () => {
    const view = repository({
      manifests: [ROOT, ENGINE],
      notices: { NOTICE: "Adapted from React-Compose-Refs, MIT." },
    });
    expect(
      checkThirdPartyNotices(
        "packages/engine/src/refs.ts",
        "Adapted from `@scope/react-compose-refs` (MIT).",
        view,
      ),
    ).toEqual([]);
  });

  test("a bare name inside another scope's package name does not count", () => {
    const claim = "Adapted from `@scope-a/compose-refs` (MIT).";
    const check = (notice: string) =>
      checkThirdPartyNotices(
        "packages/engine/src/refs.ts",
        claim,
        repository({ manifests: [ROOT, ENGINE], notices: { NOTICE: notice } }),
      );
    expect(check("@scope-b/compose-refs, MIT.")).toHaveLength(1);
    expect(check("compose-refs, MIT.")).toEqual([]);
  });

  test("a directory named like a notice is not read", () => {
    expect(filesystemRepository(REPOSITORY_ROOT).read("packages")).toBeNull();
  });

  test("a name inside a longer word does not count", () => {
    const view = repository({
      manifests: [ROOT],
      notices: { NOTICE: "Parts come from alpha-tools." },
    });
    expect(
      checkThirdPartyNotices("scripts/a.ts", "Ported from alpha (MIT).", view),
    ).toHaveLength(1);
  });
});

describe("comment groups", () => {
  test("joins consecutive line comments and keeps block comments whole", () => {
    const source = [
      "// Reset-time derivation adapted",
      "// from alpha (MIT).",
      "const a = 1; // trailing",
      "/**",
      " * Ported from beta (MIT).",
      " */",
    ].join("\n");
    const comments = [
      { type: "Line", value: " Reset-time derivation adapted", range: [0, 32] },
      { type: "Line", value: " from alpha (MIT).", range: [33, 53] },
      { type: "Line", value: " trailing", range: [67, 78] },
      {
        type: "Block",
        value: "*\n * Ported from beta (MIT).\n ",
        range: [79, 113],
      },
    ] satisfies Parameters<typeof commentGroups>[0];
    const groups = commentGroups(comments, source);
    expect(groups.map(({ text }) => projects(text))).toEqual([
      ["alpha"],
      [],
      ["beta"],
    ]);
  });
});

describe("the repository", () => {
  test("every attributed upstream resolves to a notice its package ships", () => {
    const files = repositoryFiles();
    const view = filesystemRepository(REPOSITORY_ROOT);
    for (const [file, comment, project] of files) {
      expect(projects(comment)).toEqual([project]);
      expect(checkThirdPartyNotices(file, comment, view)).toEqual([]);
    }
  });
});

/** Claims the repository carries today, each with the file that holds it. */
const repositoryFiles = (): readonly (readonly [string, string, string])[] => [
  [
    "packages/agent-engine/src/harness/codex/errors.ts",
    "Reset-time derivation adapted\nfrom t3code (MIT, `codexUsageLimits.ts`).",
    "t3code",
  ],
  [
    "packages/ui/src/components/hex-color-picker.tsx",
    "Adapted from react-colorful (MIT, Copyright 2020 Vlad Shilov).",
    "react-colorful",
  ],
  [
    "packages/ui/src/lib/utils.ts",
    "Adapted from `@radix-ui/react-compose-refs` (MIT).",
    "@radix-ui/react-compose-refs",
  ],
  [
    "packages/text-normalize/src/arabic.ts",
    "Vendored from Lucene's ArabicNormalizer (Apache-2.0).",
    "Lucene",
  ],
  [
    "packages/legal-morphology/src/slovak.ts",
    "The Slovak-specific suffix information is adapted from stemm-sk, which\nis Copyright (c) 2015 Marek Šuppa and licensed under the MIT License.",
    "stemm-sk",
  ],
  [
    "scripts/oxlint-presets/core.mjs",
    "Vendored from ultracite 7.12.0 (MIT).",
    "ultracite",
  ],
  [
    "packages/deadlines/src/holidays.generated.ts",
    "Derived from the holidays package (MIT).",
    "holidays",
  ],
];
