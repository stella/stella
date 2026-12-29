import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { createSkillTextOwner, type SkillTextOwner } from "./skill-text-owner";

const CONFLICT = "conflict";
const LOST = "lost";
const NOT_FOUND = "not found";
type FileId = "context" | "instructions";
type PersonId = "eva" | "petr";
const FILE_IDS: readonly FileId[] = ["instructions", "context"];
/** What everybody gets, under the file's own name. */
const PUBLISHED = "a";

const versionOf = (count: number) => `copy-${String(count)}`;

/** A renamed file keeps its first name as the start of the new one. */
const fileAt = (path: string): FileId =>
  FILE_IDS.find((id) => path.startsWith(id)) ??
  panic(`No file was ever at ${path}`);

type StoredFile = { content: string; path: string; writer: PersonId | null };

type ServedRequest = {
  /** Changes the skill; runs only when the version is the current one. */
  apply: () => void;
  by: PersonId;
  expected: string;
  /** The names a move takes files from. */
  from?: readonly string[];
  /** The file a save puts text into; null for any other write. */
  path: string | null;
  reply: PromiseWithResolvers<{ copyVersion: string }>;
};

/** One skill on a server that answers only when the test says so. */
const createServer = () => {
  const files = new Map<FileId, StoredFile>(
    FILE_IDS.map((id) => [id, { content: PUBLISHED, path: id, writer: null }]),
  );
  let copies = 0;
  let answers: "at once" | "when told" = "when told";
  const requests: ServedRequest[] = [];
  /** By copy an answered save made: the file as that save left it. */
  const saves = new Map<string, StoredFile>();
  const at = (path: string) =>
    [...files.values()].find((file) => file.path === path);

  const answer = (outcome: "answered" | "lost" | "unheard") => {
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
    if (next.from?.some((path) => at(path) === undefined)) {
      next.reply.reject(NOT_FOUND);
      return;
    }
    next.apply();
    copies += 1;
    // Only a save can tell from the stored text that it went through.
    if (outcome === "unheard" && next.path !== null) {
      next.reply.reject(LOST);
      return;
    }
    if (next.path !== null) {
      saves.set(
        versionOf(copies),
        at(next.path) ?? panic("A saved file is stored"),
      );
    }
    next.reply.resolve({ copyVersion: versionOf(copies) });
  };

  return {
    answer,
    /** From now on nothing waits for the server. */
    answerAtOnce: () => {
      answers = "at once";
      for (const _request of [...requests]) {
        answer("answered");
      }
    },
    answersAtOnce: () => answers === "at once",
    at,
    file: (id: FileId) => files.get(id) ?? panic("Every file is stored"),
    request: async (request: Omit<ServedRequest, "reply">) => {
      const reply = Promise.withResolvers<{ copyVersion: string }>();
      requests.push({ ...request, reply });
      if (answers === "at once") {
        answer("answered");
      }
      return await reply.promise;
    },
    requests,
    store: (id: FileId, file: StoredFile) => {
      files.set(id, file);
    },
    /** What a save stored. One save answers for one text only. */
    takeSave: (version: string) => {
      const saved = saves.get(version);
      saves.delete(version);
      return saved;
    },
    version: () => versionOf(copies),
  };
};

type Server = ReturnType<typeof createServer>;

/** What the editors of a file show while nothing is typed into it. */
type ShownFile = { content: string; path: string; version: string };

/** Someone signed in with the skill open, and the owner of their text. */
const createPerson = (server: Server, name: PersonId) => {
  const shown = new Map<FileId, ShownFile>();
  /** The last text typed into each file, until the person gives it up. */
  const typed = new Map<FileId, string>();
  const stored = new Map<FileId, string>();
  /** By typed-in file: the stored text last seen, and all that was typed. */
  const seen = new Map<symbol, string>();
  const words = new Map<symbol, Set<string>>();
  /** What the server held at a path when a refusal was looked into. */
  const lastRead = new Map<string, StoredFile | null>();
  const pauses = new Set<() => void>();
  const failures: string[] = [];
  const found: string[] = [];

  /** Every pause in the typing is over. */
  const pause = () => {
    for (const task of [...pauses]) {
      pauses.delete(task);
      task();
    }
  };
  /** The file is on screen as the server holds it. */
  const show = (path: string, content: string, version: string) => {
    shown.set(fileAt(path), { content, path, version });
    stored.set(fileAt(path), content);
    const file = owner.getSnapshot().get(path)?.file;
    if (file !== undefined) {
      seen.set(file, content);
    }
  };

  const owner: SkillTextOwner = createSkillTextOwner({
    isConflict: (error) => error === CONFLICT,
    onFailed: (path, error) => {
      failures.push(path);
      const file = owner.getSnapshot().get(path)?.file;
      if (error === CONFLICT && file !== undefined) {
        // Refused for good only over text this person has not seen, or where
        // the file was gone: a discard may have put it back since.
        const met = lastRead.get(path);
        expect(met).toBeDefined();
        expect(met?.writer).not.toBe(name);
        expect(met?.content).not.toBe(seen.get(file));
      }
    },
    onFound: ({ content, path }, copyVersion) => {
      found.push(path);
      show(path, content, copyVersion);
    },
    onSaved: ({ content, path }, { copyVersion }) => {
      // As that save left it: somebody else may have written since.
      expect(server.takeSave(copyVersion)).toEqual({
        content,
        path,
        writer: name,
      });
      show(path, content, copyVersion);
    },
    onUnsaved: () => undefined,
    onWritten: ({ copyVersion, moves, rewritten }) => {
      // The page shows the links a move changed as soon as it is answered.
      for (const [from, to] of moves) {
        const file = shownFile(fileAt(from));
        if (file.path === from) {
          shown.set(fileAt(from), { ...file, path: to });
        }
      }
      for (const { content, path } of rewritten) {
        shown.set(fileAt(path), { content, path, version: copyVersion });
      }
    },
    readStored: async (path) => {
      const file = server.at(path);
      lastRead.set(path, file ?? null);
      return await Promise.resolve(
        file === undefined
          ? null
          : { content: file.content, copyVersion: server.version() },
      );
    },
    schedule: (task) => {
      pauses.add(task);
      if (server.answersAtOnce()) {
        queueMicrotask(pause);
      }
      return () => {
        pauses.delete(task);
      };
    },
    send: async ({ content, path }, expected) => {
      const file =
        owner.getSnapshot().get(path)?.file ??
        panic(`Nothing typed at ${path}`);
      return await server.request({
        apply: () => {
          const current =
            server.at(path) ?? panic("Text sent to a path no file has");
          // Nobody saves over text they have not read.
          expect(
            current.writer === name ||
              seen.get(file) === current.content ||
              words.get(file)?.has(current.content),
          ).toBe(true);
          server.store(fileAt(path), { content, path, writer: name });
        },
        by: name,
        expected,
        path,
      });
    },
  });

  const shownFile = (id: FileId) => shown.get(id) ?? panic("Never read");
  const read = () => {
    for (const id of FILE_IDS) {
      const { content, path } = server.file(id);
      shown.set(id, { content, path, version: server.version() });
    }
  };
  read();

  return {
    failures,
    found,
    owner,
    pause,
    /** Reads the skill again, whatever is being typed. */
    read,
    shownFile,
    type: (id: FileId, content: string) => {
      const { content: before, path, version } = shownFile(id);
      owner.edit(path, content, { base: version, read: before, writer: null });
      const file =
        [...owner.getSnapshot().values()]
          .toSorted((one, other) => other.edit - one.edit)
          .at(0)?.file ?? panic("Typed text is unsaved");
      if (!seen.has(file)) {
        seen.set(file, before);
      }
      words.set(file, (words.get(file) ?? new Set()).add(content));
      typed.set(id, content);
      stored.delete(id);
    },
    typed,
    /** Whether the last typed text is waiting here, or was stored. */
    isKept: (id: FileId) => {
      const text = typed.get(id);
      const waits = [...owner.getSnapshot()].some(
        ([path, { content }]) => fileAt(path) === id && content === text,
      );
      return text === undefined || waits || stored.get(id) === text;
    },
    waits: (id: FileId) =>
      [...owner.getSnapshot().keys()].some((path) => fileAt(path) === id),
  };
};

type Person = ReturnType<typeof createPerson>;

/** Lets everything that is not waiting for the server or the clock finish. */
const settleTurns = async () => {
  const turn = Promise.withResolvers<undefined>();
  setImmediate(() => turn.resolve(undefined));
  await turn.promise;
};

const who = fc.constantFrom<PersonId>("eva", "petr");
const fileId = fc.constantFrom<FileId>("instructions", "context");
// So few texts that typing often returns to an earlier one, as an undo does.
const someText = fc.constantFrom("a", "b", "c");
const step = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      content: someText,
      id: fileId,
      type: fc.constant("type"),
      who,
    }),
  },
  { weight: 4, arbitrary: fc.record({ type: fc.constant("pause"), who }) },
  {
    weight: 8,
    arbitrary: fc.record({
      outcome: fc.constantFrom("answered", "answered", "lost", "unheard"),
      type: fc.constant("answer"),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      ids: fc.uniqueArray(fileId, { maxLength: 2, minLength: 1 }),
      /** Whether the files link to each other, so their text changes too. */
      links: fc.boolean(),
      type: fc.constant("move"),
      who,
    }),
  },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("publish"), who }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("discard"), who }) },
  { weight: 3, arbitrary: fc.record({ type: fc.constant("read"), who }) },
  {
    weight: 1,
    arbitrary: fc.record({ type: fc.constant("load-latest"), who }),
  },
);
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

/** Two people with the same skill open, and everything they can do to it. */
const createSession = () => {
  const server = createServer();
  const people = {
    eva: createPerson(server, "eva"),
    petr: createPerson(server, "petr"),
  };
  const running: Promise<unknown>[] = [];
  let renames = 0;

  const start = (work: Promise<unknown>) => {
    // What a refusal leaves behind is what the property looks at.
    const refused = (error: unknown) =>
      expect(error === CONFLICT || error === LOST || error === NOT_FOUND).toBe(
        true,
      );
    running.push(work.then(() => undefined, refused));
  };

  const move = (by: PersonId, ids: readonly FileId[], links: boolean) => {
    const { owner, shownFile } = people[by];
    const { version } = shownFile(ids[0] ?? panic("Nothing to move"));
    // The page moves files under the names it has read, from one copy.
    if (
      ids.some(
        (id) =>
          shownFile(id).path !== server.file(id).path ||
          shownFile(id).version !== version,
      )
    ) {
      return;
    }
    renames += 1;
    const targets = new Map(ids.map((id) => [id, `${id}-${String(renames)}`]));
    const linked = `links ${String(renames)}`;
    const moves = new Map(
      [...targets].map(([id, to]) => [shownFile(id).path, to]),
    );
    start(
      owner.move({ base: version, moves }, async (expected) => ({
        ...(await server.request({
          apply: () => {
            for (const [id, path] of targets) {
              const file = server.file(id);
              server.store(
                id,
                links
                  ? { content: linked, path, writer: null }
                  : { ...file, path },
              );
            }
          },
          by,
          expected,
          from: [...moves.keys()],
          path: null,
        })),
        rewritten: links
          ? [...targets.values()].map((path) => ({ content: linked, path }))
          : [],
      })),
    );
  };

  const discard = async (by: PersonId) => {
    const { owner, read, shownFile, typed } = people[by];
    await owner.write(
      async (expected) => {
        const saved = await server.request({
          apply: () => {
            for (const id of FILE_IDS) {
              server.store(id, { content: PUBLISHED, path: id, writer: null });
            }
          },
          by,
          expected,
          path: null,
        });
        owner.discard();
        typed.clear();
        return saved;
      },
      { base: shownFile("instructions").version, replaced: "all" },
    );
    read();
  };

  const loadLatest = (by: PersonId) => {
    const { owner, read, typed } = people[by];
    const refused = [...owner.getSnapshot()].filter(
      ([, { failure }]) => failure === "conflict",
    );
    if (refused.length === 0) {
      return;
    }
    read();
    owner.discardOnly(new Map(refused));
    for (const [path] of refused) {
      typed.delete(fileAt(path));
    }
  };

  const run = (action: Step) => {
    switch (action.type) {
      case "type":
        people[action.who].type(action.id, action.content);
        break;
      case "pause":
        people[action.who].pause();
        break;
      case "answer":
        server.answer(action.outcome);
        break;
      case "move":
        move(action.who, action.ids, action.links);
        break;
      case "publish": {
        const { owner, shownFile } = people[action.who];
        start(
          owner.write(
            async (expected) =>
              await server.request({
                apply: () => undefined,
                by: action.who,
                expected,
                path: null,
              }),
            { base: shownFile("instructions").version },
          ),
        );
        break;
      }
      case "discard":
        start(discard(action.who));
        break;
      case "read":
        people[action.who].read();
        break;
      case "load-latest":
        loadLatest(action.who);
        break;
      default:
        action satisfies never;
    }
  };

  return { people, run, running, server };
};

const PROPERTY_ID =
  "typed text is saved or still unsaved, never over unread text, and refused only over unread text";

test(PROPERTY_ID, async () => {
  await assertProperty(
    PROPERTY_ID,
    fc.asyncProperty(
      fc.array(step, { maxLength: 50, minLength: 1 }),
      async (steps) => {
        const { people, run, running, server } = createSession();
        const expectKept = ({ isKept }: Person) => {
          for (const id of FILE_IDS) {
            expect(isKept(id)).toBe(true);
          }
        };
        const everyone = [
          { name: "eva", person: people.eva },
          { name: "petr", person: people.petr },
        ];

        for (const action of steps) {
          run(action);
          await settleTurns();
          for (const { name, person } of everyone) {
            expectKept(person);
            for (const id of FILE_IDS) {
              // No older text is on its way behind the one that is saved.
              expect(
                !person.waits(id) &&
                  person.typed.has(id) &&
                  server.requests.some(
                    ({ by, path }) =>
                      by === name && path !== null && fileAt(path) === id,
                  ),
              ).toBe(false);
            }
          }
        }

        server.answerAtOnce();
        for (const { person } of everyone) {
          person.pause();
          await person.owner.settle();
        }
        await Promise.all(running);
        for (const { person } of everyone) {
          expectKept(person);
          // After a fresh read the next text always goes through.
          person.owner.discard();
          person.read();
          person.type("instructions", "after");
          expect(await person.owner.settle()).toBe(true);
          expect(server.file("instructions").content).toBe("after");
        }
      },
    ),
  );
});

test("text typed after somebody else's change was put in place is refused", async () => {
  const server = createServer();
  const { failures, owner, type } = createPerson(server, "eva");
  server.answerAtOnce();
  // The proposal replaced the instructions; the editor still shows the old.
  await owner.write(
    async (expected) =>
      await server.request({
        apply: () =>
          server.store("instructions", {
            content: "proposed",
            path: "instructions",
            writer: "petr",
          }),
        by: "eva",
        expected,
        path: null,
      }),
    { base: server.version(), replaced: ["instructions"] },
  );
  type("instructions", "typed");
  type("context", "typed");
  await owner.settle();

  expect(server.file("instructions").content).toBe("proposed");
  expect(server.file("context").content).toBe("typed");
  expect(owner.getSnapshot().get("instructions")).toMatchObject({
    content: "typed",
    failure: "conflict",
  });
  expect(failures).toEqual(["instructions"]);
});

test("a colleague in another file of the skill holds nobody up", async () => {
  const { people, server } = createSession();
  server.answerAtOnce();
  people.eva.type("instructions", "Eva's");
  expect(await people.eva.owner.settle()).toBe(true);
  people.petr.type("context", "Petr's");
  expect(await people.petr.owner.settle()).toBe(true);
  people.eva.type("instructions", "Eva's again");
  expect(await people.eva.owner.settle()).toBe(true);

  expect(server.file("instructions").content).toBe("Eva's again");
  expect(server.file("context").content).toBe("Petr's");
});

test.each([
  { name: "the same text", next: null, stored: "typed" },
  { name: "text typed on", next: "typed on", stored: "typed on" },
])(
  "$name goes through after a save whose answer was lost",
  async ({ next, stored }) => {
    const server = createServer();
    const { found, owner, pause, type } = createPerson(server, "eva");
    type("context", "typed");
    pause();
    await settleTurns();
    server.answer("unheard");
    await settleTurns();
    expect(owner.getSnapshot().get("context")?.failure).toBe("other");

    server.answerAtOnce();
    if (next !== null) {
      type("context", next);
    }
    expect(await owner.settle()).toBe(true);
    expect(server.file("context").content).toBe(stored);
    expect(found).toEqual(["context"]);
  },
);

test("another person's text is no answer to a lost save", async () => {
  const { people, server } = createSession();
  const { eva, petr } = people;
  eva.type("context", "typed");
  eva.pause();
  await settleTurns();
  server.answer("unheard");
  await settleTurns();
  server.answerAtOnce();
  petr.read();
  petr.type("context", "theirs");
  expect(await petr.owner.settle()).toBe(true);

  expect(await eva.owner.settle()).toBe(false);
  expect(server.file("context").content).toBe("theirs");
  expect(eva.owner.getSnapshot().get("context")).toMatchObject({
    content: "typed",
    failure: "conflict",
  });
});

test("text refused while its file was moved away is saved on the next try", async () => {
  const { people, run, running, server } = createSession();
  const { eva } = people;
  const steps: Step[] = [
    { ids: ["instructions"], links: false, type: "move", who: "petr" },
    { ids: ["instructions"], links: false, type: "move", who: "petr" },
    { ids: ["instructions"], links: false, type: "move", who: "eva" },
    { content: "b", id: "instructions", type: "type", who: "eva" },
    { type: "discard", who: "petr" },
  ];
  for (const action of steps) {
    run(action);
    await settleTurns();
  }
  server.answerAtOnce();
  expect(await eva.owner.settle()).toBe(false);
  await Promise.all(running);
  expect(eva.owner.getSnapshot().get("instructions")).toMatchObject({
    content: "b",
    failure: "conflict",
  });

  expect(await eva.owner.settle()).toBe(true);
  expect(server.file("instructions")).toMatchObject({
    content: "b",
    path: "instructions",
    writer: "eva",
  });
});

test("a file keeps its name until its text is saved", async () => {
  const server = createServer();
  const { owner, type } = createPerson(server, "eva");
  type("context", "typed");
  const moved = owner.move(
    {
      base: server.version(),
      moves: new Map([["context", "context-1"]]),
    },
    async () => await Promise.resolve(panic("Moved too early")),
  );
  await settleTurns();
  server.answer("lost");

  expect(await moved).toEqual({ paths: ["context"], type: "unsaved" });
  expect(server.file("context").path).toBe("context");
  expect(owner.getSnapshot().get("context")?.failure).toBe("other");
});

test("text typed while several files move goes to their new paths", async () => {
  const { people, run, running, server } = createSession();
  const { eva } = people;
  run({
    ids: ["instructions", "context"],
    links: false,
    type: "move",
    who: "eva",
  });
  await settleTurns();
  eva.type("instructions", "typed");
  eva.type("context", "typed too");
  server.answerAtOnce();
  await Promise.all(running);

  expect([...eva.owner.getSnapshot().keys()]).toEqual([
    "instructions-1",
    "context-1",
  ]);
  expect(await eva.owner.settle()).toBe(true);
  expect(server.file("instructions")).toMatchObject({
    content: "typed",
    path: "instructions-1",
  });
  expect(server.file("context")).toMatchObject({
    content: "typed too",
    path: "context-1",
  });
});

test("text typed over links a move changed waits at the new path", async () => {
  const { people, run, running, server } = createSession();
  const { eva } = people;
  run({ ids: ["context"], links: true, type: "move", who: "eva" });
  await settleTurns();
  eva.type("context", "typed");
  server.answerAtOnce();
  await Promise.all(running);

  expect(await eva.owner.settle()).toBe(false);
  expect(server.file("context").content).toBe("links 1");
  expect(eva.owner.getSnapshot().get("context-1")).toMatchObject({
    content: "typed",
    failure: "conflict",
  });
});

test("files are deleted once what was typed into them is saved", async () => {
  const server = createServer();
  const { owner, type } = createPerson(server, "eva");
  const paths = [...FILE_IDS];
  const deleted: string[] = [];
  const remove = async () =>
    await owner.remove(
      { base: server.version(), paths },
      async (expected) =>
        await server.request({
          apply: () => {
            deleted.push(...paths);
          },
          by: "eva",
          expected,
          path: null,
        }),
    );
  type("context", "typed");
  const refused = remove();
  await settleTurns();
  server.answer("lost");
  expect(await refused).toEqual({ paths: ["context"], type: "unsaved" });
  expect(deleted).toEqual([]);

  server.answerAtOnce();
  expect(await remove()).toMatchObject({ type: "done" });
  expect(server.file("context").content).toBe("typed");
  expect(deleted).toEqual(paths);
});

test("a discarded rename gives the old path back to the restored file", async () => {
  const { people, run, running, server } = createSession();
  const { eva } = people;
  server.answerAtOnce();
  run({ ids: ["context"], links: false, type: "move", who: "eva" });
  await Promise.all(running);
  eva.read();
  run({ type: "discard", who: "eva" });
  await Promise.all(running);

  eva.type("context", "typed");
  expect(await eva.owner.settle()).toBe(true);
  expect(server.file("context")).toMatchObject({
    content: "typed",
    path: "context",
  });
});
