import { Result, TaggedError } from "better-result";
import { expect, test } from "bun:test";

import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatLocalRunTarget,
} from "@stll/api-contract/chat-run-target";

import {
  type ComposerChoice,
  ComposerChoiceSuperseded,
  createComposerChoice,
} from "./composer-choice";

class WriteRefused extends TaggedError("WriteRefused")<{ message: string }> {}

const CODEX: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};
const CLOUD_MODEL = "openai::gpt-5";
const STORED: ComposerChoice = {
  model: null,
  reasoningEffort: null,
  runTarget: CHAT_CLOUD_RUN_TARGET,
};

/**
 * An owner whose writes wait until the test answers them, in the order they
 * were sent, with a server that stores what each accepted write carried.
 */
const harness = () => {
  const sent: {
    choice: ComposerChoice;
    answer: PromiseWithResolvers<Result<void, WriteRefused>>;
  }[] = [];
  const arrived: PromiseWithResolvers<undefined>[] = [];
  const stored: ComposerChoice[] = [];
  const failures: (ComposerChoiceSuperseded | WriteRefused)[] = [];
  const server: { choice: ComposerChoice; reads: "answered" | "failed" } = {
    choice: STORED,
    reads: "answered",
  };
  let refetches = 0;
  /** What the reads after a failed one wait for. */
  let readable: Promise<unknown> = Promise.resolve();
  const owner = createComposerChoice<WriteRefused>({
    write: async (choice) => {
      const answer = Promise.withResolvers<Result<void, WriteRefused>>();
      sent.push({ choice, answer });
      arrived.shift()?.resolve(undefined);
      const result = await answer.promise;
      if (Result.isOk(result)) {
        server.choice = choice;
      }
      return result;
    },
    stored: (choice) => {
      stored.push(choice);
    },
    refetch: async () => {
      refetches += 1;
      if (server.reads === "failed") {
        return await Promise.resolve(refused());
      }
      await readable;
      stored.push(server.choice);
      return await Promise.resolve(ok());
    },
    failed: (error) => {
      failures.push(error);
    },
    shown: () => stored.at(-1) ?? STORED,
  });
  /** The `index`th write, once the owner has sent it. */
  const write = async (index: number) => {
    if (sent.length <= index) {
      const next = Promise.withResolvers<undefined>();
      arrived.push(next);
      await next.promise;
    }
    return sent[index] ?? panicMissing(index);
  };
  return {
    owner,
    sent,
    stored,
    failures,
    server,
    write,
    refetches: () => refetches,
    holdReads: () => {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      readable = promise;
      return () => {
        resolve(undefined);
      };
    },
  };
};

const panicMissing = (index: number): never => {
  throw new Error(`write ${String(index)} was never sent`);
};

const ok = () => Result.ok(undefined);
const refused = () =>
  Result.err(new WriteRefused({ message: "The server refused the choice" }));

test("a run target picked while a model is still being written keeps that model", async () => {
  const { owner, write } = harness();
  owner.pick(STORED, { model: CLOUD_MODEL, reasoningEffort: null });
  owner.pick(STORED, { runTarget: CODEX });

  const first = await write(0);
  expect(first.choice).toEqual({ ...STORED, model: CLOUD_MODEL });
  first.answer.resolve(ok());
  const second = await write(1);
  expect(second.choice).toEqual({
    model: CLOUD_MODEL,
    reasoningEffort: null,
    runTarget: CODEX,
  });
  second.answer.resolve(ok());
  expect(await owner.settled()).toEqual(ok());
  expect(owner.desired()).toBeNull();
});

test("the menus read the run target picked while its write is still pending", async () => {
  const { owner, write } = harness();
  owner.pick(STORED, { runTarget: CODEX });
  expect(owner.desired()?.runTarget).toEqual(CODEX);

  (await write(0)).answer.resolve(ok());
  await owner.settled();
  expect(owner.desired()).toBeNull();
});

test("every stored write lands in order, and a failed one shows what the server stores", async () => {
  const { owner, write, stored, failures, refetches } = harness();
  owner.pick(STORED, { runTarget: CODEX });
  owner.pick(STORED, { model: CLOUD_MODEL, reasoningEffort: null });

  (await write(0)).answer.resolve(ok());
  const second = await write(1);
  // The newer pick carries the run target the older one is storing.
  expect(second.choice.runTarget).toEqual(CODEX);
  second.answer.resolve(refused());

  const settled = await owner.settled();
  expect(Result.isError(settled)).toBe(true);
  expect(refetches()).toBe(1);
  // The first write landed although a newer one existed; the reread shows
  // what the server holds: the computer, without the refused model.
  expect(stored).toEqual([
    { ...STORED, runTarget: CODEX },
    { ...STORED, runTarget: CODEX },
  ]);
  expect(owner.desired()).toBeNull();
  expect(failures).toHaveLength(1);
});

test("picks queued behind a failed write are dropped and their sends refused", async () => {
  const { owner, write, sent } = harness();
  owner.pick(STORED, { runTarget: CODEX });
  owner.pick(STORED, { model: CLOUD_MODEL, reasoningEffort: null });

  (await write(0)).answer.resolve(refused());
  const settled = await owner.settled();
  expect(
    Result.isError(settled) && ComposerChoiceSuperseded.is(settled.error),
  ).toBe(true);
  expect(sent).toHaveLength(1);
  expect(owner.desired()).toBeNull();
});

test("a pick made after a failure is written as usual", async () => {
  const { owner, write } = harness();
  owner.pick(STORED, { runTarget: CODEX });
  (await write(0)).answer.resolve(refused());
  await owner.settled();

  owner.pick(STORED, { runTarget: CODEX });
  (await write(1)).answer.resolve(ok());
  expect(await owner.settled()).toEqual(ok());
});

test("a failed write stops the sends that wait for it, and no later one", async () => {
  const { owner, write, stored, failures } = harness();
  owner.pick(STORED, { runTarget: CODEX });
  owner.pick(STORED, { model: CLOUD_MODEL, reasoningEffort: null });
  const waiting = [owner.settled(), owner.settled()];
  (await write(0)).answer.resolve(refused());
  for (const send of waiting) {
    expect(Result.isError(await send)).toBe(true);
  }
  // Said once, and the stored choice shows again: the next send goes there.
  expect(failures).toHaveLength(1);
  expect(stored.at(-1)).toEqual(STORED);
  expect(await owner.settled()).toEqual(ok());
  expect(failures).toHaveLength(1);
});

test("while the stored choice cannot be read after a failed write, each send says so, and goes once it can", async () => {
  const { owner, write, failures, server, stored } = harness();
  server.reads = "failed";
  owner.pick(STORED, { runTarget: CODEX });
  (await write(0)).answer.resolve(refused());
  await owner.settled();
  expect(failures).toHaveLength(1);

  expect(Result.isError(await owner.settled())).toBe(true);
  expect(failures).toHaveLength(2);
  expect(stored).toEqual([]);

  server.reads = "answered";
  expect(await owner.settled()).toEqual(ok());
  expect(stored).toEqual([STORED]);
  expect(failures).toHaveLength(2);
});

test("a send whose stored choice turns out to be another one than was shown does not go, and the next one does", async () => {
  const elsewhere: ComposerChoice[] = [
    { ...STORED, runTarget: CODEX },
    { ...STORED, model: CLOUD_MODEL },
  ];
  for (const choice of elsewhere) {
    const { owner, write, failures, server, stored } = harness();
    server.reads = "failed";
    owner.pick(STORED, { model: "openai::gpt-5-mini" });
    (await write(0)).answer.resolve(refused());
    await owner.settled();

    // Another device stored it meanwhile.
    server.choice = choice;
    server.reads = "answered";
    const held = await owner.settled();
    expect(
      Result.isError(held) && ComposerChoiceSuperseded.is(held.error),
    ).toBe(true);
    expect(stored).toEqual([choice]);
    expect(failures).toHaveLength(2);

    expect(await owner.settled()).toEqual(ok());
    expect(failures).toHaveLength(2);
  }
});

test("a pick made while a send reads the stored choice again stands, and the send goes on to it", async () => {
  const { owner, write, failures, server, holdReads } = harness();
  server.reads = "failed";
  owner.pick(STORED, { model: CLOUD_MODEL });
  (await write(0)).answer.resolve(refused());
  await owner.settled();
  expect(failures).toHaveLength(1);

  // Another device stored a choice meanwhile, and the member picks their own
  // before it is read.
  const elsewhere = { ...STORED, model: "openai::gpt-5-mini" };
  server.choice = elsewhere;
  server.reads = "answered";
  const release = holdReads();
  const send = owner.settled();
  owner.pick(STORED, { runTarget: CODEX });
  release();

  expect(await send).toEqual(ok());
  expect(failures).toHaveLength(1);
  expect(owner.desired()?.runTarget).toEqual(CODEX);
  // The send asks again, and waits for the pick's own write.
  const goesOn = owner.settled();
  (await write(1)).answer.resolve(ok());
  expect(await goesOn).toEqual(ok());
  expect(owner.desired()).toBeNull();
  expect(server.choice.runTarget).toEqual(CODEX);
});
