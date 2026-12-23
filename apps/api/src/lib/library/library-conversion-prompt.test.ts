/** Every act, decision and book here is invented. */
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  LIBRARY_CITATION_RESOLUTION_REASONS,
  LIBRARY_EDITION_LABEL_MAX_LENGTH,
  LIBRARY_LANGUAGE_MAX_LENGTH,
  LIBRARY_PUBLISHER_MAX_LENGTH,
  LIBRARY_WORK_AUTHOR_MAX_LENGTH,
  LIBRARY_WORK_TITLE_MAX_LENGTH,
} from "@stll/api-contract/library";
import { libraryConversionPrompt } from "@stll/api-contract/library-conversion-prompt";
import {
  LIBRARY_EU_OLD_NUMBERS,
  LIBRARY_EU_OLD_NUMBERS_RULE,
  LIBRARY_FRONT_MATTER_FIELDS,
  LIBRARY_FRONT_MATTER_GUIDE,
  LIBRARY_IMPORT_MAX_FILES,
  LIBRARY_LAW_ADDRESSES,
  LIBRARY_LAW_REFERENCE_TYPES,
  LIBRARY_LINK_REASON_GUIDE,
  LIBRARY_MARKDOWN_EXAMPLE,
  LIBRARY_MARKDOWN_LIMITS,
  LIBRARY_MARKDOWN_MAX_BYTES,
  LIBRARY_MARKDOWN_MAX_NESTING,
  LIBRARY_MARKDOWN_MAX_REFERENCES,
} from "@stll/api-contract/library-markdown";
import {
  MARKDOWN_EXTENSIONS,
  MARKDOWN_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import {
  STELLA_CLI_IDENTITY_COMMAND,
  STELLA_CLI_INSTALL_COMMAND,
  STELLA_CLI_LIBRARY_IMPORT_COMMAND,
  STELLA_CLI_LIBRARY_MARKDOWN_VERSION,
  STELLA_CLI_UPDATE_COMMAND,
} from "@stll/api-contract/stella-cli";

import { importCommitManifestSchema } from "@/api/handlers/library/imports/create";
import commitUploads from "@/api/handlers/library/imports/uploads/commits/create";
import inspectUploads from "@/api/handlers/library/imports/uploads/previews/create";
import { createSafeId } from "@/api/lib/branded-types";

import { buildApp } from "../../../../../packages/cli/src/build-cli-tree";
import { generatedRouteMap } from "../../../../../packages/cli/src/generated/route-map";
import { importLibraryFiles } from "../../../../../packages/cli/src/import-library";
import { parseLawAddress } from "./law-address";
import { readMarkdownBook } from "./markdown-book";
import {
  checkLibrarySourceSize,
  validateLibrarySourceFormat,
} from "./source-upload";

const SERVER = "https://api.example.com";
const prompt = libraryConversionPrompt({ serverUrl: `${SERVER}/` });

const read = (source: string) =>
  readMarkdownBook(new TextEncoder().encode(source), new Set());

const linesOf = (count: number, line: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => line(index)).join("\n");

test("the example of the prompt is a book without a remark", () => {
  expect(prompt).toContain(LIBRARY_MARKDOWN_EXAMPLE);
  const { description, links } = read(LIBRARY_MARKDOWN_EXAMPLE).unwrap();
  expect(description.problems).toEqual([]);
  // What the example states is all understood, and it states every form.
  expect(description.lawAsOf.type).toBe("day");
  expect(description.commentsOn.type).toBe("act");
  expect(new Set(links.map(({ target }) => target.type))).toEqual(
    new Set(["address", "reference"]),
  );
  const kinds = links.map(({ target }) =>
    target.type === "unlisted_reference" || target.address === null
      ? panic("A link of the example has no address")
      : parseLawAddress(target.address, new Set()).type,
  );
  expect(new Set(kinds)).toEqual(
    new Set(LIBRARY_LAW_ADDRESSES.map(({ kind }) => kind)),
  );
});

/** The stored anchors of the EU places the guide shows. */
const EU_ANCHORS: ReadonlyMap<string, string> = new Map([
  ["#art_6.par_1.pt_f", "art_6-par_1-pt_f"],
  ["#rct_47", "rec_47"],
  ["#anx_IV", "anx_IV"],
]);

test("every address the prompt shows is read as it says", () => {
  for (const { kind, address, provisions, wording } of LIBRARY_LAW_ADDRESSES) {
    expect(prompt).toContain(address);
    expect(parseLawAddress(address, new Set()).type).toBe(kind);
    for (const { fragment } of provisions) {
      expect(prompt).toContain(fragment);
      expect(parseLawAddress(`${address}${fragment}`, new Set())).toMatchObject(
        {
          provision: {
            type: "anchor",
            anchor:
              kind === "eu_act" ? EU_ANCHORS.get(fragment) : fragment.slice(1),
          },
        },
      );
    }
    if (wording !== null) {
      expect(prompt).toContain(wording.address);
      expect(parseLawAddress(wording.address, new Set())).toMatchObject({
        date: wording.day,
      });
    }
  }
});

test("an old EU number leads to an address that is understood", () => {
  expect(prompt).toContain(LIBRARY_EU_OLD_NUMBERS_RULE);
  for (const { named, address } of LIBRARY_EU_OLD_NUMBERS) {
    expect(LIBRARY_EU_OLD_NUMBERS_RULE).toContain(`"${named}": \`${address}\``);
    expect(parseLawAddress(address, new Set()).type).toBe("eu_act");
  }
});

test("the prompt names every field, source type, reason, extension and limit", () => {
  for (const field of LIBRARY_FRONT_MATTER_FIELDS) {
    expect(prompt).toContain(
      `- \`${field}\`: ${LIBRARY_FRONT_MATTER_GUIDE[field].meaning}.`,
    );
  }
  for (const type of LIBRARY_LAW_REFERENCE_TYPES) {
    expect(prompt).toContain(`\`${type}\``);
  }
  for (const reason of LIBRARY_CITATION_RESOLUTION_REASONS) {
    expect(prompt).toContain(
      `\n  - \`${reason}\`: ${LIBRARY_LINK_REASON_GUIDE[reason]}.`,
    );
  }
  for (const extension of MARKDOWN_EXTENSIONS) {
    expect(prompt).toContain(`\`${extension}\``);
    expect(
      validateLibrarySourceFormat(new File(["# A"], `book${extension}`)),
    ).toEqual(Result.ok("markdown"));
  }
  for (const { what, limit } of LIBRARY_MARKDOWN_LIMITS) {
    expect(prompt).toContain(`- ${what}: ${limit}.`);
  }
});

describe("a stated limit is the enforced one", () => {
  test("the size of a file", () => {
    const accepts = (size: number) =>
      checkLibrarySourceSize("markdown", size).isOk();
    expect(accepts(LIBRARY_MARKDOWN_MAX_BYTES)).toBe(true);
    expect(accepts(LIBRARY_MARKDOWN_MAX_BYTES + 1)).toBe(false);
  });

  test("the files of an import, in the server and in the client", async () => {
    const uploadsOf = (count: number) =>
      Array.from({ length: count }, () => ({
        uploadId: createSafeId<"libraryImportUpload">(),
        fileName: "book.md",
        mimeType: MARKDOWN_MIME_TYPE,
      }));
    const serverAccepts = (count: number) =>
      v.safeParse(inspectUploads.config.body, { uploads: uploadsOf(count) })
        .success &&
      v.safeParse(commitUploads.config.body.entries.uploads, uploadsOf(count))
        .success;
    expect(serverAccepts(LIBRARY_IMPORT_MAX_FILES)).toBe(true);
    expect(serverAccepts(LIBRARY_IMPORT_MAX_FILES + 1)).toBe(false);

    // The client reads its first file only once it has taken the number.
    const clientReads = async (count: number) => {
      let hasRead = false;
      await importLibraryFiles({
        dependencies: {
          invoke: async () => await Promise.resolve(panic("Nothing is sent")),
          put: async () => await Promise.resolve(panic("Nothing is sent")),
          readLocalFile: async () => {
            hasRead = true;
            return await Promise.resolve(Result.err("no such file"));
          },
        },
        input: {
          filePaths: Array.from(
            { length: count },
            (_, index) =>
              `book-${String(index)}${MARKDOWN_EXTENSIONS[index % 2] ?? ""}`,
          ),
        },
      });
      return hasRead;
    };
    expect(await clientReads(LIBRARY_IMPORT_MAX_FILES)).toBe(true);
    expect(await clientReads(LIBRARY_IMPORT_MAX_FILES + 1)).toBe(false);
  });

  test("the nesting", () => {
    const accepts = (depth: number) => read(`${">".repeat(depth)} a`).isOk();
    expect(accepts(LIBRARY_MARKDOWN_MAX_NESTING)).toBe(true);
    expect(accepts(LIBRARY_MARKDOWN_MAX_NESTING + 1)).toBe(false);
  });

  test("the sources", () => {
    const { links, description } = read(
      `---\nreferences:\n${linesOf(LIBRARY_MARKDOWN_MAX_REFERENCES + 1, (index) => `  - {id: k${String(index + 1)}, type: legislation}`)}\n---\n\nViz [@k${String(LIBRARY_MARKDOWN_MAX_REFERENCES)}] a [@k${String(LIBRARY_MARKDOWN_MAX_REFERENCES + 1)}].`,
    ).unwrap();
    expect(links.map(({ target }) => target.type)).toEqual([
      "reference",
      "unlisted_reference",
    ]);
    expect(description.problems).toEqual([
      { field: "references", line: LIBRARY_MARKDOWN_MAX_REFERENCES + 3 },
    ]);
  });

  test("the length of a field, and what the import takes", () => {
    const limits = [
      { field: "title", limit: LIBRARY_WORK_TITLE_MAX_LENGTH },
      { field: "author", limit: LIBRARY_WORK_AUTHOR_MAX_LENGTH },
      { field: "edition", limit: LIBRARY_EDITION_LABEL_MAX_LENGTH },
      { field: "publisher", limit: LIBRARY_PUBLISHER_MAX_LENGTH },
      { field: "language", limit: LIBRARY_LANGUAGE_MAX_LENGTH },
    ] as const;
    const manifestOf = (
      field: (typeof limits)[number]["field"],
      text: string,
    ) => ({
      mode: "new_work",
      parts: [{ fileIndex: 0, logicalPartId: "a", partLabel: "a" }],
      ...(field === "author" ? { authors: [text] } : {}),
      ...(field === "edition" ? { editionLabel: text } : {}),
      ...(field === "title" || field === "publisher" || field === "language"
        ? { [field]: text }
        : {}),
    });
    for (const { field, limit } of limits) {
      expect(LIBRARY_FRONT_MATTER_GUIDE[field].value).toContain(String(limit));
      for (const length of [limit, limit + 1]) {
        const text = "a".repeat(length);
        const { problems } = read(
          `---\n${field}: ${text}\n---\n\nText.`,
        ).unwrap().description;
        const isAccepted = length === limit;
        expect(problems).toEqual(isAccepted ? [] : [{ field, line: 2 }]);
        expect(
          v.safeParse(importCommitManifestSchema, manifestOf(field, text))
            .success,
        ).toBe(isAccepted);
      }
    }
  });
});

describe("the commands of the prompt", () => {
  const { root } = buildApp(generatedRouteMap);
  const commandAt = (words: readonly string[]) => {
    let target: typeof root | undefined = root;
    for (const word of words) {
      target =
        target !== undefined && "getRoutingTargetForInput" in target
          ? target.getRoutingTargetForInput(word)
          : undefined;
    }
    return target !== undefined && "usesFlag" in target
      ? target
      : panic(`The client has no command ${words.join(" ")}`);
  };
  const flagsOf = (text: string) =>
    [...text.matchAll(/--([a-z][a-z-]*)/gu)].map((match) =>
      // The client declares its flags in camel case and takes them in kebab.
      (match[1] ?? "").replace(/-([a-z])/gu, (_, letter: string) =>
        letter.toUpperCase(),
      ),
    );

  test("exist in the client, with every flag", () => {
    const commands = [...prompt.matchAll(/^ *stella .+$/gmu)].map((match) =>
      match[0].trim(),
    );
    expect(commands.length).toBeGreaterThanOrEqual(3);
    for (const command of commands) {
      const [words = ""] = command.split(" --");
      const target = commandAt(words.split(" ").slice(1));
      for (const flag of flagsOf(command)) {
        expect([command, flag, target.usesFlag(flag, "original")]).toEqual([
          command,
          flag,
          true,
        ]);
      }
      expect(command).toContain(`--server ${SERVER}`);
    }
    // The flags the text explains belong to the import.
    const importCommand = commandAt(
      STELLA_CLI_LIBRARY_IMPORT_COMMAND.split(" ").slice(1),
    );
    const explained = [...prompt.matchAll(/`(--[a-z-]+)`/gu)].flatMap((match) =>
      flagsOf(match[0]),
    );
    expect(explained.length).toBeGreaterThan(0);
    for (const flag of explained) {
      expect([flag, importCommand.usesFlag(flag, "original")]).toEqual([
        flag,
        true,
      ]);
    }
  });

  test("name the account and organization before anything is uploaded", () => {
    const identity = prompt.indexOf(
      `${STELLA_CLI_IDENTITY_COMMAND} --server ${SERVER}`,
    );
    expect(identity).toBeGreaterThan(-1);
    expect(identity).toBeLessThan(
      prompt.indexOf(STELLA_CLI_LIBRARY_IMPORT_COMMAND),
    );
  });

  test("name the oldest client that serves them, and its update", () => {
    expect(prompt).toContain(
      `stella ${STELLA_CLI_LIBRARY_MARKDOWN_VERSION} or newer`,
    );
    expect(prompt).toContain(STELLA_CLI_UPDATE_COMMAND);
    commandAt(STELLA_CLI_UPDATE_COMMAND.split(" ").slice(1));
  });

  test("install the client as its own guide says", async () => {
    expect(prompt).toContain(STELLA_CLI_INSTALL_COMMAND);
    expect(
      await Bun.file(
        new URL("../../../../../packages/cli/README.md", import.meta.url),
      ).text(),
    ).toContain(STELLA_CLI_INSTALL_COMMAND);
  });
});

test("the public guide states the same facts", async () => {
  const guide = await Bun.file(
    new URL("../../../../../docs/library-markdown-books.md", import.meta.url),
  ).text();
  expect(guide).toContain(
    `stella ${STELLA_CLI_LIBRARY_MARKDOWN_VERSION} or newer`,
  );
  expect(guide).toContain(`\`\`\`markdown\n${LIBRARY_MARKDOWN_EXAMPLE}\n`);
  expect(guide).toContain(LIBRARY_EU_OLD_NUMBERS_RULE);
  const rows = guide
    .split("\n")
    .filter((line) => line.startsWith("| ") && !line.startsWith("| -"))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
  const code = (text: string | null | undefined) =>
    text === null || text === undefined ? "" : `\`${text}\``;
  expect(rows).toEqual([
    ["Field", "Meaning", "Value"],
    ...LIBRARY_FRONT_MATTER_FIELDS.map((field) => {
      const { meaning, value } = LIBRARY_FRONT_MATTER_GUIDE[field];
      return [code(field), meaning, value];
    }),
    [
      "Source",
      "Named as",
      "Address",
      "One provision",
      "The text of one day",
      "Target",
    ],
    ...LIBRARY_LAW_ADDRESSES.map((entry) => [
      entry.source,
      entry.named,
      code(entry.address),
      entry.provisions
        .map(({ named, fragment }) => `${named}: ${code(fragment)}`)
        .join("; "),
      code(entry.wording?.address),
      entry.check === "kept" ? "Kept, not checked" : "Looked up",
    ]),
    ["What", "Limit", "Past it"],
    ...LIBRARY_MARKDOWN_LIMITS.map(({ what, limit, past }) => [
      what,
      limit,
      past,
    ]),
    ["Reason", "What to do"],
    ...LIBRARY_CITATION_RESOLUTION_REASONS.map((reason) => [
      code(reason),
      LIBRARY_LINK_REASON_GUIDE[reason],
    ]),
  ]);
});
