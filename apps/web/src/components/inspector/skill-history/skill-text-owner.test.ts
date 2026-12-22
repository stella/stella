import { panic } from "better-result";
import { expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { createSkillTextOwner, type SkillFileText } from "./skill-text-owner";

const CONFLICT = "conflict";
const LOST = "lost";
type FileId = "context" | "instructions";
const STORED = new Map<FileId, string>([
  ["instructions", "a"],
  ["context", "a"],
]);

const versionOf = (count: number) => `copy-${String(count)}`;

type ServedRequest = {
  expected: string;
  /** Answers the request; throws what the server refuses. */
  apply: () => void;
  path: string | null;
  reply: PromiseWithResolvers<{ copyVersion: string }>;
};

/** One skill on a server that answers only when the test says so. */
const createWorld = () => {
  const files = new Map<string, string>(STORED);
  const paths = new Map<FileId, string>(
    [...STORED.keys()].map((id) => [id, id]),
  );
  /** The last copy in which somebody else changed a file. */
  const foreign = new Map<FileId, number>();
  let copies = 0;
  let answers: "at once" | "when told" = "when told";
  const requests: ServedRequest[] = [];
  const pauses = new Set<() => void>();
  const failures: string[] = [];

  const answer = (outcome: "answered" | "lost") => {
    const next = requests.shift();
    if (next === undefined) {
      return;
    }
    if (outcome === "lost") {
      next.reply.reject(LOST);
      return;
    }
    if (next.expected !== versionOf(copies)) {
      next.reply.reject(CONFLICT);
      return;
    }
    next.apply();
    copies += 1;
    next.reply.resolve({ copyVersion: versionOf(copies) });
  };
  const pause = () => {
    for (const task of [...pauses]) {
      pauses.delete(task);
      task();
    }
  };

  const request = async (
    expected: string,
    path: string | null,
    apply: () => void,
  ) => {
    const reply = Promise.withResolvers<{ copyVersion: string }>();
    requests.push({ apply, expected, path, reply });
    if (answers === "at once") {
      answer("answered");
    }
    return await reply.promise;
  };
  const owner = createSkillTextOwner({
    isConflict: (error) => error === CONFLICT,
    onFailed: (path) => failures.push(path),
    onSaved: () => undefined,
    onWritten: () => undefined,
    schedule: (task) => {
      pauses.add(task);
      if (answers === "at once") {
        queueMicrotask(pause);
      }
      return () => pauses.delete(task);
    },
    send: async ({ content, path }: SkillFileText, expected) =>
      await request(expected, path, () => {
        if (!files.has(path)) {
          panic("Text sent to a path no file has");
        }
        files.set(path, content);
      }),
  });
  return {
    failures,
    files,
    foreign,
    owner,
    paths,
    requests,
    request,
    version: () => versionOf(copies),
    copies: () => copies,
    changeByOther: (id: FileId, content: string) => {
      copies += 1;
      files.set(pathOf(paths, id), content);
      foreign.set(id, copies);
    },
    answer,
    /** From now on nothing waits for the server or for the clock. */
    answerAtOnce: () => {
      answers = "at once";
      pause();
      for (const _request of [...requests]) {
        answer("answered");
      }
    },
    /** Every pause in the typing is over. */
    pause,
  };
};

const pathOf = (paths: ReadonlyMap<FileId, string>, id: FileId) =>
  paths.get(id) ?? panic("Every file has a path");

/** Lets everything that is not waiting for the server or the clock finish. */
const settleTurns = async () => {
  const turn = Promise.withResolvers<undefined>();
  setImmediate(() => turn.resolve(undefined));
  await turn.promise;
};

const fileId = fc.constantFrom<FileId>("instructions", "context");
// So few texts that typing often returns to an earlier one, as an undo does.
const content = fc.constantFrom("a", "b", "c");
const step = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      content,
      editor: fc.constantFrom("page", "inspector"),
      id: fileId,
      type: fc.constant("edit"),
    }),
  },
  { weight: 3, arbitrary: fc.record({ type: fc.constant("pause") }) },
  {
    weight: 5,
    arbitrary: fc.record({
      outcome: fc.constantFrom("answered", "answered", "lost"),
      type: fc.constant("answer"),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ id: fileId, type: fc.constant("rename") }),
  },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("publish") }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("read") }) },
  {
    weight: 1,
    arbitrary: fc.record({
      content,
      id: fileId,
      type: fc.constant("change-by-other"),
    }),
  },
);

const PROPERTY_ID =
  "the last typed text is saved or still unsaved, and never over unread text";

test(PROPERTY_ID, async () => {
  await assertProperty(
    PROPERTY_ID,
    fc.asyncProperty(
      fc.array(step, { maxLength: 40, minLength: 1 }),
      async (steps) => {
        const world = createWorld();
        const { files, foreign, owner, paths } = world;
        const writers = { inspector: Symbol("i"), page: Symbol("p") };
        /** The last text typed into each file, until somebody replaces it. */
        const typed = new Map<FileId, string>();
        /** The copy whose text the editors of a file show. */
        const shown = new Map<FileId, number>(
          [...STORED.keys()].map((id) => [id, 0]),
        );
        const running: Promise<unknown>[] = [];
        const renaming = new Set<FileId>();
        let renames = 0;

        const unsavedOf = (id: FileId) =>
          owner.getSnapshot().get(pathOf(paths, id));
        const start = (work: Promise<unknown>) => {
          // What a refusal leaves behind is what the property looks at.
          const refused = (error: unknown) =>
            expect([CONFLICT, LOST]).toContain(error);
          running.push(work.then(() => undefined, refused));
        };
        const read = () => {
          for (const id of STORED.keys()) {
            shown.set(id, world.copies());
          }
        };

        const run = (action: (typeof steps)[number]) => {
          switch (action.type) {
            case "edit":
              owner.edit(pathOf(paths, action.id), action.content, {
                base: versionOf(shown.get(action.id) ?? 0),
                writer: writers[action.editor],
              });
              typed.set(action.id, action.content);
              break;
            case "pause":
              world.pause();
              break;
            case "answer": {
              const next = world.requests.at(0);
              const before = world.copies();
              world.answer(action.outcome);
              if (world.copies() > before && next?.path) {
                const id = [...STORED.keys()].find(
                  (candidate) => pathOf(paths, candidate) === next.path,
                );
                // Nobody saves over text they have not read.
                expect(
                  id !== undefined &&
                    (foreign.get(id) ?? 0) <= (shown.get(id) ?? 0),
                ).toBe(true);
              }
              break;
            }
            case "rename": {
              if (renaming.has(action.id)) {
                break;
              }
              renaming.add(action.id);
              renames += 1;
              const from = pathOf(paths, action.id);
              const to = `${action.id}-${String(renames)}`;
              const renamed = owner.rename(
                { base: versionOf(shown.get(action.id) ?? 0), from, to },
                async (expected) =>
                  await world.request(expected, null, () => {
                    const text = files.get(from);
                    if (text === undefined) {
                      panic("Renamed a file that is gone");
                    }
                    files.delete(from);
                    files.set(to, text);
                    paths.set(action.id, to);
                  }),
              );
              start(renamed.finally(() => renaming.delete(action.id)));
              break;
            }
            case "publish":
              start(
                owner.write(
                  async (expected) =>
                    await world.request(expected, null, () => undefined),
                  { base: versionOf(shown.get("instructions") ?? 0) },
                ),
              );
              break;
            case "read":
              // Text that is not saved keeps the copy it was typed over.
              if (owner.getSnapshot().size === 0) {
                read();
              }
              break;
            case "change-by-other":
              if (unsavedOf(action.id) === undefined) {
                typed.delete(action.id);
              }
              world.changeByOther(action.id, action.content);
              break;
            default:
              action satisfies never;
          }
        };

        for (const action of steps) {
          run(action);
          await settleTurns();
          for (const [id, text] of typed) {
            const unsaved = unsavedOf(id);
            expect(unsaved?.content ?? files.get(pathOf(paths, id))).toBe(text);
            if (unsaved === undefined) {
              // No older text is on its way behind the one that is saved.
              expect(
                world.requests.some(({ path }) => path === pathOf(paths, id)),
              ).toBe(false);
            }
          }
        }

        world.answerAtOnce();
        await Promise.all([owner.settle(), ...running]);
        for (const [id, text] of typed) {
          expect(unsavedOf(id)?.content ?? files.get(pathOf(paths, id))).toBe(
            text,
          );
        }
        // After a fresh read the next text always goes through.
        owner.discard();
        read();
        owner.edit(pathOf(paths, "instructions"), "after", {
          base: world.version(),
          writer: writers.page,
        });
        expect(await owner.settle()).toBe(true);
        expect(files.get(pathOf(paths, "instructions"))).toBe("after");
      },
    ),
  );
});

test("text typed after somebody else's change was put in place is refused", async () => {
  const world = createWorld();
  const { files, owner } = world;
  const base = world.version();
  // The proposal replaced the instructions; the editor still shows the old.
  const applied = owner.write(
    async (expected) =>
      await world.request(expected, null, () =>
        files.set("instructions", "proposed"),
      ),
    { base, replaced: ["instructions"] },
  );
  world.answerAtOnce();
  await applied;

  owner.edit("instructions", "typed", { base, writer: null });
  owner.edit("context", "typed", { base, writer: null });
  await owner.settle();

  expect(files.get("instructions")).toBe("proposed");
  expect(files.get("context")).toBe("typed");
  expect(owner.getSnapshot().get("instructions")).toMatchObject({
    content: "typed",
    failure: "conflict",
  });
  expect(world.failures).toEqual(["instructions"]);
});

test("a file keeps its name until its text is saved", async () => {
  const world = createWorld();
  const { files, owner } = world;
  owner.edit("context", "typed", { base: world.version(), writer: null });
  const renamed = owner.rename(
    { base: world.version(), from: "context", to: "renamed" },
    async (expected) =>
      await world.request(expected, null, () => panic("Renamed too early")),
  );
  await settleTurns();
  world.answer("lost");

  expect(await renamed).toBeNull();
  expect(files.has("context")).toBe(true);
  expect(owner.getSnapshot().get("context")?.failure).toBe("other");
});
