import { assert, type Choice, choice, host, test } from "@anomaly/tear/mbt";
import { panic } from "better-result";
import { setImmediate, setTimeout as delay } from "node:timers/promises";

import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
} from "@stll/api-contract/chat-command";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";

import {
  createChatCommandClient,
  postChatRequest,
} from "@/features/chat/chat-fetch";
import type { ChatPostAnswer } from "@/features/chat/chat-fetch";
// A refusal is worded in the page's language.
import "@/i18n/i18n-store";
import { keysOf } from "@/lib/arrays";

// A member posts chat requests, one at a time, and tries again when told that
// one failed. Attempts start, stall, are stored, refused or lost, and their
// answers arrive in any order, also after the member's next try. An attempt
// whose connection is gone runs on at the server, which may take it after it
// refused a later one. The page reads the thread when it likes. The client is
// the production one; the server and the network are the model's.

const REQUEST_NAMES = {
  /** Two messages, each a command. */
  message: "message",
  other: "other",
  /** An answer to a question: a command that adds no message. */
  reply: "reply",
  /** An edit, a regeneration: a request that is no command. */
  rewrite: "rewrite",
} as const;
type RequestName = keyof typeof REQUEST_NAMES;
const REQUESTS = keysOf(REQUEST_NAMES);

/** What the server makes of an attempt, whose answer is still to arrive. */
type Stage =
  | "preparing"
  /** Stored in a turn, by this attempt. */
  | "taken"
  /** An earlier attempt of the command was stored. */
  | "replay"
  /** Refused once the server had looked for the command's receipt. */
  | "refused"
  /** Refused before anything looked. */
  | "turned_away";

/** What the page's end of an attempt's connection stands at. */
type Line =
  | "open"
  /** Gone without the server's answer, which goes on with the attempt. */
  | "lost"
  | "answered";

/** How the page loses an attempt: with its connection, or to something before
 *  the server that gave up on it and answered in its place. */
type Loss = "connection" | "gateway";

type Act =
  | { op: "post"; request: RequestName }
  /** An attempt stays unanswered for as long as the client waits for one. */
  | { op: "stall" }
  | {
      op: "decide";
      attempt: number;
      stage: "taken" | "refused" | "turned_away";
    }
  /** The answer arrives; a turn it took may have failed before its stream. */
  | { op: "answer"; attempt: number; turn: "streams" | "failed" }
  | { op: "lose"; attempt: number; by: Loss }
  /** The page shows the thread as stored. */
  | { op: "read" };

type Told = "taken" | "not_sent" | "unknown";

type Try = {
  readonly request: RequestName;
  /** Tries of one thing the member said, until told or shown that it is in
   *  the thread. */
  readonly saying: number;
  /** Whether the first answer to arrive named a turn. */
  heard: "a turn" | "no turn" | null;
  told: Told | null;
  /** Whether, when the member was told, every attempt under the try's id had
   *  been answered, and refused. */
  isRefusedThroughout: boolean;
};

type AttemptSnap = {
  readonly by: number;
  /** What the server knows the request by: a command's id is one over all of
   *  its attempts. */
  readonly identity: number;
  readonly isTaken: boolean;
  readonly line: Line;
  readonly stage: Stage;
};

type Snap = {
  attempts: readonly AttemptSnap[];
  isWaiting: boolean;
  tries: readonly Try[];
};

type Attempt = {
  readonly by: number;
  readonly commandId: string | null;
  readonly identity: number;
  readonly messageId: string;
  isTaken: boolean;
  line: Line;
  stage: Stage;
  readonly answer: (response: Response) => void;
  readonly fail: (error: Error) => void;
};

type App = {
  readonly attempts: Attempt[];
  readonly client: ReturnType<typeof createChatCommandClient>;
  readonly leaveNetwork: () => void;
  readonly sayings: Record<RequestName, number>;
  readonly tries: Try[];
  readonly waits: Set<() => void>;
  activity: number;
};

const CHAT_URL = "https://example.test/v1/chat/";
const MESSAGE_ID_HEADER = "x-model-message-id";

const settle = async (app: App) => {
  for (let pass = 0; pass < 64; pass += 1) {
    const before = app.activity;
    for (let turn = 0; turn < 4; turn += 1) {
      await setImmediate();
    }
    await delay(0);
    await setImmediate();
    if (app.activity === before) {
      return;
    }
  }
};

const openApp = (): App => {
  const identities = new Map<string, number>();
  const waits = new Set<() => void>();
  const previousFetch = globalThis.fetch;
  const app: App = {
    activity: 0,
    attempts: [],
    client: createChatCommandClient({
      digest: async (content) => await Promise.resolve(content),
      wait: async (_ms, signal) => {
        const { promise, resolve } = Promise.withResolvers<undefined>();
        const end = () => {
          waits.delete(end);
          resolve(undefined);
        };
        waits.add(end);
        signal.addEventListener("abort", end, { once: true });
        await promise;
      },
    }),
    leaveNetwork: () => {
      globalThis.fetch = previousFetch;
    },
    sayings: { message: 0, other: 0, reply: 0, rewrite: 0 },
    tries: [],
    waits,
  };
  globalThis.fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      app.activity += 1;
      const headers = new Headers(init?.headers);
      const messageId =
        headers.get(MESSAGE_ID_HEADER) ?? panic("A request of no message");
      const commandId = headers.get(CHAT_COMMAND_ID_HEADER);
      const key = commandId ?? messageId;
      const identity = identities.get(key) ?? identities.size;
      identities.set(key, identity);
      const answered = Promise.withResolvers<Response>();
      app.attempts.push({
        answer: answered.resolve,
        by: app.tries.length - 1,
        commandId,
        fail: answered.reject,
        identity,
        isTaken: false,
        line: "open",
        messageId,
        stage: "preparing",
      });
      return await answered.promise;
    },
    { preconnect: previousFetch.preconnect },
  );
  return app;
};

const toldOf = (answer: ChatPostAnswer): Told => {
  switch (answer.type) {
    case "answered":
    case "replayed":
      return "taken";
    case "failed":
      return answer.delivery;
    default:
      answer satisfies never;
      return panic("Unhandled chat post answer");
  }
};

/** The member knows that the thread holds what they said: the same words from
 *  now on say it once more. */
const markSaid = ({ sayings }: App, { request, saying }: Try) => {
  if (sayings[request] === saying) {
    sayings[request] += 1;
  }
};

/** What the thread shows of a try once the server has it: the message, or the
 *  question answered. */
const shownBy = ({ request, saying }: Try, messageId: string) => [
  request === "reply" ? `question-${String(saying)}` : messageId,
];

/** The page reads the thread, and the member sees what they said in it. */
const readThread = (app: App) => {
  const taken = app.attempts.filter(({ isTaken }) => isTaken);
  app.client.stored(
    new Set(
      taken.flatMap(({ by, messageId }) =>
        shownBy(app.tries[by] ?? panic("An attempt of no try"), messageId),
      ),
    ),
  );
  for (const { by } of taken) {
    markSaid(app, app.tries[by] ?? panic("An attempt of no try"));
  }
};

/** What the command that posts `posted` says, and where the thread shows it. */
const commandOf = (
  posted: Try,
  messageId: string,
): Parameters<App["client"]["post"]>[0] => ({
  // Each question is asked, and so answered, once.
  content:
    posted.request === "reply"
      ? `reply ${String(posted.saying)}`
      : posted.request,
  showsAs: shownBy(posted, messageId),
});

const isRefusedThroughout = ({ attempts }: App, by: number): boolean => {
  const ids = new Set(
    attempts.filter((sent) => sent.by === by).map((sent) => sent.identity),
  );
  return attempts
    .filter(({ identity }) => ids.has(identity))
    .every(
      ({ line, stage }) =>
        line === "answered" && (stage === "refused" || stage === "turned_away"),
    );
};

const post = async (app: App, request: RequestName) => {
  const posted: Try = {
    heard: null,
    isRefusedThroughout: false,
    request,
    saying: app.sayings[request],
    told: null,
  };
  const by = app.tries.length;
  const messageId = `message-${String(by)}`;
  app.tries.push(posted);
  const init = {
    body: "{}",
    headers: { [MESSAGE_ID_HEADER]: messageId },
    method: "POST",
  };
  const answer =
    request === "rewrite"
      ? await postChatRequest(CHAT_URL, init)
      : await app.client.post(commandOf(posted, messageId), CHAT_URL, init);
  posted.told = toldOf(answer);
  posted.isRefusedThroughout = isRefusedThroughout(app, by);
  app.activity += 1;
  if (posted.told === "taken") {
    markSaid(app, posted);
  }
};

const responseOf = (
  { commandId, stage }: Attempt,
  turn: "streams" | "failed",
): Response => {
  const named = { [CHAT_RESPONSE_HEADER.turnId]: "turn" };
  switch (stage) {
    case "taken":
      return turn === "streams"
        ? new Response("data: {}\n\n", { headers: named })
        : Response.json(
            { message: "Refused" },
            { headers: named, status: 429 },
          );
    case "replay":
      return Response.json(
        { code: CHAT_COMMAND_ERROR_CODE.replayed, message: "Accepted before" },
        { headers: named, status: 409 },
      );
    case "refused":
      return Response.json(
        { message: "Refused" },
        {
          headers:
            commandId === null
              ? {}
              : { [CHAT_RESPONSE_HEADER.commandNotAccepted]: commandId },
          status: 409,
        },
      );
    case "turned_away":
      return Response.json({ message: "Refused" }, { status: 429 });
    case "preparing":
      return panic("The server has no answer to this attempt");
    default:
      stage satisfies never;
      return panic("Unknown stage");
  }
};

const chat = host<App, Act, Act["op"], Snap>({
  open: openApp,
  act: async (app, action) => {
    const { attempts, tries, waits } = app;
    const attemptAt = (index: number) =>
      attempts[index] ?? panic("Unknown attempt");
    switch (action.op) {
      case "post":
        post(app, action.request).catch((error: unknown) => {
          panic("The client failed", error);
        });
        break;
      case "stall":
        for (const end of waits) {
          end();
        }
        break;
      case "decide": {
        const attempt = attemptAt(action.attempt);
        const isReceipted =
          attempt.commandId !== null &&
          attempts.some(
            ({ identity, isTaken }) => isTaken && identity === attempt.identity,
          );
        if (action.stage === "turned_away" || !isReceipted) {
          attempt.stage = action.stage;
          attempt.isTaken = action.stage === "taken";
        } else {
          attempt.stage = "replay";
        }
        break;
      }
      case "answer": {
        const attempt = attemptAt(action.attempt);
        const response = responseOf(attempt, action.turn);
        const posted = tries[attempt.by] ?? panic("An attempt of no try");
        posted.heard ??= response.headers.has(CHAT_RESPONSE_HEADER.turnId)
          ? "a turn"
          : "no turn";
        attempt.line = "answered";
        attempt.answer(response);
        break;
      }
      case "lose": {
        const attempt = attemptAt(action.attempt);
        attempt.line = "lost";
        switch (action.by) {
          case "connection":
            attempt.fail(new TypeError("Failed to fetch"));
            break;
          case "gateway": {
            const posted = tries[attempt.by] ?? panic("An attempt of no try");
            posted.heard ??= "no turn";
            attempt.answer(new Response("Gateway timeout", { status: 504 }));
            break;
          }
          default:
            action.by satisfies never;
            return panic("Unknown loss");
        }
        break;
      }
      case "read":
        readThread(app);
        break;
      default:
        action satisfies never;
        return panic("Unknown action");
    }
    await settle(app);
    return action.op;
  },
  observe: ({ attempts, tries, waits }) => ({
    attempts: attempts.map(({ by, identity, isTaken, line, stage }) => ({
      by,
      identity,
      isTaken,
      line,
      stage,
    })),
    isWaiting: waits.size > 0,
    tries: structuredClone(tries),
  }),
  close: async (app) => {
    // An attempt on its way holds its deadline until it is answered; answered,
    // it is not sent again.
    for (const { answer, line } of app.attempts) {
      if (line === "open") {
        answer(Response.json({ message: "Closed" }, { status: 429 }));
      }
    }
    await settle(app);
    app.leaveNetwork();
  },
});

export default test<Act, Record<string, never>, { chat: typeof chat }>({
  id: "chat-post-delivery",
  maxSteps: 24,
  hosts: { chat },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const { attempts, isWaiting, tries } = w.snapshots.chat;
    const out: Choice<Act>[] = [];
    const last = tries.at(-1);
    if (tries.every(({ told }) => told !== null)) {
      for (const request of REQUESTS) {
        // Most of all the member tries again what may not have arrived.
        const isTriedAgain =
          last?.told === "unknown" && last.request === request;
        out.push(choice<Act>({ op: "post", request }, isTriedAgain ? 16 : 2));
      }
    }
    const newest = attempts.length - 1;
    if (isWaiting) {
      // An attempt that stalls at once is the start of every overlap.
      const isFirst = attempts[newest]?.by !== attempts[newest - 1]?.by;
      out.push(choice<Act>({ op: "stall" }, isFirst ? 12 : 2));
    }
    if (attempts.some(({ isTaken }) => isTaken)) {
      out.push(choice<Act>({ op: "read" }, 1));
    }
    for (const [attempt, { line, stage }] of attempts.entries()) {
      // The network is slow to settle an attempt once another has started.
      const pace = attempt === newest ? 4 : 1;
      if (stage === "preparing") {
        out.push(
          choice<Act>({ op: "decide", attempt, stage: "taken" }, pace),
          choice<Act>({ op: "decide", attempt, stage: "refused" }, 2 * pace),
          choice<Act>({ op: "decide", attempt, stage: "turned_away" }, 1),
        );
      }
      if (line !== "open") {
        continue;
      }
      out.push(
        choice<Act>({ op: "lose", attempt, by: "connection" }, 1),
        choice<Act>({ op: "lose", attempt, by: "gateway" }, 1),
      );
      if (stage !== "preparing") {
        out.push(
          choice<Act>({ op: "answer", attempt, turn: "streams" }, 2 * pace),
        );
      }
      if (stage === "taken") {
        out.push(
          choice<Act>({ op: "answer", attempt, turn: "failed" }, 2 * pace),
        );
      }
    }
    return out;
  },
  act(w, action) {
    w.hosts.chat.send(action);
  },
  check(w) {
    const { attempts, tries } = w.snapshots.chat;
    for (const [index, tried] of tries.entries()) {
      const { heard, request, saying, told } = tried;
      const said = `try ${String(index)} of the ${request} is told ${String(told)}`;
      const identities = new Set(
        attempts.filter(({ by }) => by === index).map((sent) => sent.identity),
      );
      assert(
        told !== "not_sent" ||
          !attempts.some(
            ({ identity, isTaken }) => isTaken && identities.has(identity),
          ),
        "told-unsent-only-when-never-taken",
        `${said}, and the server took it`,
      );
      assert(
        told !== "unknown" || !tried.isRefusedThroughout,
        "told-unsent-once-every-attempt-was-refused",
        `${said}, though all of its attempts were refused and none was lost`,
      );
      assert(
        told === null || heard !== "a turn" || told === "taken",
        "an-answer-naming-a-turn-is-heard-as-taken",
        `${said}, though its answer named a turn`,
      );
      assert(
        told !== "taken" || heard === "a turn",
        "told-taken-only-when-taken",
        `${said}, though no answer named a turn`,
      );
      assert(
        told !== null ||
          attempts.some(({ by, line }) => by === index && line === "open"),
        "every-try-ends",
        `${said}, and none of its attempts is on its way`,
      );
      const takenFor = new Set(
        attempts.flatMap(({ by, identity, isTaken }) =>
          isTaken &&
          tries[by]?.request === request &&
          tries[by].saying === saying
            ? [identity]
            : [],
        ),
      );
      assert(
        told !== "taken" || takenFor.size > 0,
        "told-taken-only-when-this-saying-was-taken",
        `${said}, and the server took only what was said before it`,
      );
      assert(
        request === "rewrite" || takenFor.size <= 1,
        "said-once-taken-once",
        `the server took saying ${String(saying)} of the ${request} ${String(takenFor.size)} times`,
      );
    }
  },
});
