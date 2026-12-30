import { describe, expect, test } from "bun:test";
import path from "node:path";
import * as v from "valibot";

import { CORE_WORKFLOW } from "../apps/web/e2e/core/workflows";
import { fixedTexts } from "../packages/scripts/src/i18n-fixed-texts";
import { coreJourneys, journeysToRun, report } from "./changed-journeys";
import {
  changedRegisterEntries,
  changedTexts,
  type Journey,
  JOURNEY_CAP,
  namedTexts,
  runsJourney,
  selectJourneys,
} from "./changed-journeys-selection";

const root = path.resolve(import.meta.dir, "..");
const spec = (name: string) => `apps/web/e2e/core/${name}.spec.ts`;

const files: Record<string, string> = {
  [spec("chat-share")]:
    'test("a", { tag: CORE_WORKFLOW.chatShare }, () => page.getByText("This chat is no longer shared with you."));',
  [spec("chat-history")]:
    'import { openChat } from "../helpers/chat"; test("b", { tag: CORE_WORKFLOW.chatHistory }, () => page.getByRole("button", { name: /^delete (chat|thread)$/i }));',
  "apps/web/e2e/helpers/chat.ts":
    'export const openChat = (page) => page.getByRole("button", { name: "Open the chat list" });',
  "packages/api-contract/src/chat.ts": 'export const limit = "Delete chat";',
};
const read = (file: string) => files[file] ?? "";
const journey = (name: string, ...imports: string[]): Journey => ({
  spec: spec(name),
  source: read(spec(name)),
  files: new Set([spec(name), ...imports]),
});
const journeys = [
  journey("chat-share", "packages/api-contract/src/chat.ts"),
  journey(
    "chat-history",
    "apps/web/e2e/helpers/chat.ts",
    "apps/web/e2e/core/workflows.ts",
  ),
];
const nothing = { journeys, changedFiles: [], registers: [], texts: [], read };
const pickedBy = (selection: ReturnType<typeof selectJourneys>) =>
  [...selection.picked].map(([file, reasons]) => [
    path.basename(file, ".spec.ts"),
    ...reasons.map(({ rule }) => rule),
  ]);

describe("the journeys a change selects", () => {
  test("are those whose spec or helper changed, not what the register or a product package reaches", () => {
    const changed = (...changedFiles: string[]) =>
      pickedBy(selectJourneys({ ...nothing, changedFiles }));
    expect(changed(spec("chat-share"))).toEqual([
      ["chat-share", "changed file"],
    ]);
    expect(changed("apps/web/e2e/helpers/chat.ts")).toEqual([
      ["chat-history", "changed file"],
    ]);
    expect(
      changed(
        "apps/web/e2e/core/workflows.ts",
        "packages/api-contract/src/chat.ts",
      ),
    ).toEqual([]);
  });

  test("include the one whose register entry changed, by tag, screens or evidence", () => {
    const area = (
      screens: string,
      evidence: string,
      tag = "@core-chat-share",
    ) =>
      `const tags = { chatShare: "${tag}", chatHistory: "@core-chat-history" } as const;
export const chatArea = {
  tags,
  covers: { [tags.chatShare]: { screens: ["${screens}"] } },
  required: { [tags.chatShare]: ["${evidence}"], [tags.chatHistory]: ["navigation"] },
};`;
    const file = "apps/web/e2e/core/areas/chat.ts";
    const before = area("/chat", "share");
    const changes = [
      area("/chat/new", "share"),
      area("/chat", "unshare"),
      area("/chat", "share", "@core-chat-shared"),
    ];
    for (const after of changes) {
      expect(changedRegisterEntries({ file, before, after })).toEqual([
        "chatShare",
      ]);
    }
    expect(changedRegisterEntries({ file, before, after: before })).toEqual([]);
    expect(
      pickedBy(
        selectJourneys({
          ...nothing,
          registers: [{ file, before, after: area("/chat", "unshare") }],
        }),
      ),
    ).toEqual([["chat-share", "register entry"]]);
  });

  test("include the one that names a text which is gone or reads differently", () => {
    const old = new Map([
      ["chat.noLongerShared", "This chat is no longer shared with you."],
      ["chat.open", "Open the chat list"],
      ["chat.same", "Same as before"],
    ]);
    const now = new Map([
      ["chat.open", "Show the chat list"],
      ["chat.same", "Same as before"],
    ]);
    const selection = selectJourneys({
      ...nothing,
      texts: changedTexts(old, now),
    });
    expect(pickedBy(selection)).toEqual([
      ["chat-share", "English text"],
      ["chat-history", "English text"],
    ]);
  });

  test("leave out a text that more than six journeys name, and say so", () => {
    const named = (count: number) => {
      const many = Array.from({ length: count }, (_value, index) =>
        spec(`many-${String(index)}`),
      );
      return selectJourneys({
        ...nothing,
        journeys: many.map((file) => ({
          spec: file,
          source: "",
          files: new Set([file]),
        })),
        texts: [{ key: "common.actions", text: "Actions" }],
        read: () => 'page.getByText("Actions");',
      });
    };
    expect(named(6).picked.size).toBe(6);
    const common = named(7);
    expect(common.picked.size).toBe(0);
    expect(report(common)).toContain(
      'Not used, 7 journeys name it: common.actions: "Actions"',
    );
  });

  test("do not run above the cap, and the report says who covers them", () => {
    const pickedOf = (count: number) => ({
      picked: new Map(
        Array.from({ length: count }, (_value, index) => [
          spec(`many-${String(index)}`),
          [{ rule: "changed file" as const, because: "a|b" }],
        ]),
      ),
      common: [],
    });
    expect(journeysToRun(pickedOf(JOURNEY_CAP))).toHaveLength(JOURNEY_CAP);
    expect(journeysToRun(pickedOf(1))).toEqual(["e2e/core/many-0.spec.ts"]);
    const over = pickedOf(JOURNEY_CAP + 1);
    expect(journeysToRun(over)).toEqual([]);
    expect(report(over)).toContain(
      "Too many: 19 journeys, over 18. None runs here, the nightly run covers them.",
    );
  });
});

describe("texts", () => {
  test("of a message are the parts its values cannot change", () => {
    expect(fixedTexts("Remove access for {name}")).toEqual([
      "Remove access for",
    ]);
    expect(fixedTexts("<b>Delete</b> chat")).toEqual(["Delete chat"]);
    expect(
      fixedTexts(
        "{count, plural, one {# open task} other {# open tasks}} left",
      ),
    ).toEqual(["open task", "open tasks", "left"]);
    expect(fixedTexts("{count}")).toEqual([]);
  });

  test("a test names are its strings and its patterns without operators", () => {
    expect(
      namedTexts(
        "a.spec.ts",
        `import x from "module"; f("Save", \`Total \${sum} due\`, /^Sent\\.$/u, /a|b/u);`,
      ).toSorted(),
    ).toEqual(["Save", "Sent.", "Total", "due"]);
  });
});

const stepSchema = v.looseObject({ name: v.string() });
const workflowSchema = v.object({
  on: v.looseObject({}),
  jobs: v.record(
    v.string(),
    v.looseObject({
      steps: v.optional(v.array(stepSchema)),
      permissions: v.optional(v.record(v.string(), v.string())),
    }),
  ),
});
const workflow = async (name: string) =>
  v.parse(
    workflowSchema,
    Bun.YAML.parse(
      await Bun.file(path.join(root, ".github/workflows", name)).text(),
    ),
  );

describe("changed-journeys.yml", () => {
  test("starts for every file that can select a journey, and only for a pull request", async () => {
    const { on } = await workflow("changed-journeys.yml");
    expect(Object.keys(on)).toEqual(["pull_request"]);
    const { paths } = v.parse(
      v.object({ paths: v.array(v.string()) }),
      on["pull_request"],
    );
    const globs = paths.map((pattern) => new Bun.Glob(pattern));
    const english = [
      ...new Bun.Glob("apps/web/src/i18n/namespaces/en/*.json").scanSync(root),
    ];
    expect(english.length).toBeGreaterThan(0);
    const selecting = new Set([
      ...english,
      ...coreJourneys().flatMap((entry) =>
        [...entry.files].filter((file) => file.startsWith("apps/web/e2e/")),
      ),
    ]);
    expect(selecting.size).toBeGreaterThan(100);
    expect(
      [...selecting].filter((file) => !globs.some((glob) => glob.match(file))),
    ).toEqual([]);
  });

  test("runs a journey the way the nightly run does", async () => {
    const own = (await workflow("changed-journeys.yml")).jobs["journeys"];
    const night = (await workflow("core-journeys.yml")).jobs["journeys"];
    const nightly = new Map(night?.steps?.map((step) => [step.name, step]));
    const differ = own?.steps?.filter(
      (step) => !Bun.deepEquals(step, nightly.get(step.name)),
    );
    expect(differ?.map(({ name }) => name)).toEqual([
      "Start docker stack and API server",
      "Run the changed journeys",
      "Upload the traces",
      "Upload server logs",
    ]);
    const ownNames = new Set(own?.steps?.map(({ name }) => name));
    expect([...nightly.keys()].filter((name) => !ownNames.has(name))).toEqual([
      "Run the journeys",
      "Upload the journey report",
      "Run the failed journeys a second time",
      "Upload the second run's report",
    ]);
    expect(own?.permissions).toEqual(night?.permissions);
  });

  test("uses no secret but the workflow token and saves no cache", async () => {
    const source = await Bun.file(
      path.join(root, ".github/workflows/changed-journeys.yml"),
    ).text();
    expect(
      new Set([...source.matchAll(/secrets\.(\w+)/gu)].map(([, name]) => name)),
    ).toEqual(new Set(["GITHUB_TOKEN"]));
    expect(source).not.toMatch(/actions\/cache|cache-write/u);
  });
});

test("the register rule finds a spec for every journey, and a journey for every spec", async () => {
  // Every pull request selects the journeys under `specs/` with the rest of
  // that suite, and those under `core/flagged/` need a stack of their own, so
  // this workflow leaves both out.
  const elsewhere = await Promise.all(
    ["apps/web/e2e/specs/*.spec.ts", "apps/web/e2e/core/flagged/*.spec.ts"]
      .flatMap((pattern) => [...new Bun.Glob(pattern).scanSync(root)])
      .map(async (file) => await Bun.file(path.join(root, file)).text()),
  );
  const names = Object.keys(CORE_WORKFLOW);
  const own = coreJourneys();
  expect(
    names.filter(
      (name) =>
        ![...own.map(({ source }) => source), ...elsewhere].some((source) =>
          runsJourney(source, name),
        ),
    ),
  ).toEqual([]);
  expect(
    own
      .filter(({ source }) => !names.some((name) => runsJourney(source, name)))
      .map((entry) => entry.spec),
  ).toEqual([]);
});
