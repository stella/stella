import { panic, Result, TaggedError } from "better-result";

import {
  type ScheduleTimeout,
  scheduleTimeout,
} from "@stll/concurrency/schedule-timeout";
import { createTtlFlightCache } from "@stll/concurrency/ttl-flight-cache";
import { createDetached, type DetachedRejectionSink } from "@stll/errors";
import {
  createFetchWithTimeout,
  type Fetcher,
  fetchWithTimeout,
} from "@stll/fetch";

import { createSlots } from "../../slots";
import type { HarnessTurn } from "../adapter";
import { createEventQueue } from "../event-queue";
import type { HarnessEvent } from "../events";

/**
 * The real addresses of an answer's web sources, for an agent that links them
 * through a redirect of its provider: every such link looks the same, and
 * only one request tells where it leads. The request reads the redirect's
 * `Location` and nothing else; the address itself is never asked. A link that
 * cannot be read stays as the agent wrote it.
 */

/** From the moment a link is complete, its wait for a free slot included. */
export const SOURCE_LINK_WAIT_MS = 2000;
/** How long text that may start a link waits for the rest of it. */
export const SOURCE_LINK_HOLD_MS = 2000;
export const SOURCE_LINKS_AT_ONCE = 4;
/** Different links one turn asks about. */
export const SOURCE_LINKS_PER_TURN = 40;
/** Links in a row the host leaves unanswered before the turn asks no more. */
export const SOURCE_LINKS_UNANSWERED_MAX = 2;
/** The longest link that is read, and the longest address that is taken. */
export const SOURCE_LINK_MAX_CHARS = 2048;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);

type SourceLinkFailure =
  | "timed_out"
  /** Its time ran out before a request could start. */
  | "no_free_slot"
  | "stopped"
  | "unreachable"
  | "unexpected_status"
  | "no_location"
  | "refused_location"
  | "too_many_links"
  /** Not asked, or given up: the host left the links before it unanswered. */
  | "host_silent";

class SourceLinkError extends TaggedError("SourceLinkError")<{
  reason: SourceLinkFailure;
  message: string;
}> {}

/** How many links of a turn stayed as they were, by reason; never which. */
export class SourceLinksUnreadError extends TaggedError(
  "SourceLinksUnreadError",
)<{
  counts: Readonly<Partial<Record<SourceLinkFailure, number>>>;
  message: string;
}> {}

type SourceLinkResult = Result<string, SourceLinkError>;

const unread = (reason: SourceLinkFailure): SourceLinkResult =>
  Result.err(
    new SourceLinkError({ reason, message: "The source link was not read." }),
  );

/**
 * Characters an address may hold that end a Markdown link, an address in
 * angle brackets, code or a table cell, or that begin math.
 */
const MARKDOWN_BREAKING = /[()<>[\]\\"|^{}`$\s]/gu;

/** Markdown reads an HTML entity in an address as the character it names. */
const HTML_ENTITY = /(?<name>&(?:[a-z][\da-z]*|#\d+|#x[\da-f]+));/giu;

const NOT_ASCII = /\P{ASCII}/u;

const percentEncoded = (character: string) =>
  `%${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(2, "0")}`;

/** `location` as it may stand in the answer; it is outside data. */
const sourceAddress = (
  location: string,
  redirect: string,
): SourceLinkResult => {
  const url = URL.parse(location);
  if (
    // Header bytes are not read as UTF-8: it would be another address.
    NOT_ASCII.test(location) ||
    url?.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.host === new URL(redirect).host ||
    // An IPv6 host: its brackets cannot be encoded.
    url.host.includes("[")
  ) {
    return unread("refused_location");
  }
  // The parsed address is ASCII: anything else in it is encoded already.
  const address = url.href
    .replaceAll(MARKDOWN_BREAKING, percentEncoded)
    .replaceAll(HTML_ENTITY, "$<name>%3B");
  return address.length > SOURCE_LINK_MAX_CHARS
    ? unread("refused_location")
    : Result.ok(address);
};

type LinkReaderOptions = {
  redirect: string;
  fetch: Fetcher | undefined;
  schedule: ScheduleTimeout;
};

/** Asks where a turn's links lead, each link once. */
const createLinkReader = ({
  redirect,
  fetch: fetcher,
  schedule,
}: LinkReaderOptions) => {
  const request =
    fetcher === undefined ? fetchWithTimeout : createFetchWithTimeout(fetcher);
  const inSlot = createSlots(SOURCE_LINKS_AT_ONCE);
  /** Each link's outcome, for as long as the turn runs. */
  const outcomes = createTtlFlightCache<SourceLinkResult>({
    ttlMs: Number.POSITIVE_INFINITY,
    maxEntries: Number.POSITIVE_INFINITY,
    now: () => 0,
  });
  let asked = 0;
  /** Settles each link still waiting. */
  const waiting = new Set<(result: SourceLinkResult) => void>();
  const counts = new Map<SourceLinkFailure, number>();
  /** Set once the turn asks no more. */
  let closed: "stopped" | "host_silent" | null = null;
  let unanswered = 0;

  const failed = (reason: SourceLinkFailure) => {
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
    return unread(reason);
  };

  const close = (reason: "stopped" | "host_silent") => {
    // A stop also ends what a silent host had closed.
    closed = closed === "stopped" ? closed : reason;
    for (const settle of [...waiting]) {
      settle(unread(reason));
    }
  };

  const ask = async (link: string, signal: AbortSignal) => {
    const answered = await Result.tryPromise(
      async () =>
        await request(link, {
          redirect: "manual",
          credentials: "omit",
          signal,
          // A backstop: the link's own wait ends first and aborts this.
          timeout: { type: "total", ms: 2 * SOURCE_LINK_WAIT_MS },
        }),
    );
    if (Result.isError(answered)) {
      return unread("unreachable");
    }
    const { status, headers } = answered.value;
    if (!REDIRECT_STATUSES.has(status)) {
      return unread("unexpected_status");
    }
    const location = headers.get("location");
    return location === null
      ? unread("no_location")
      : sourceAddress(location, redirect);
  };

  const start = async (link: string): Promise<SourceLinkResult> => {
    if (closed !== null) {
      return failed(closed);
    }
    if (asked >= SOURCE_LINKS_PER_TURN) {
      return failed("too_many_links");
    }
    asked += 1;
    const { promise, resolve } = Promise.withResolvers<SourceLinkResult>();
    const controller = new AbortController();
    /** Only a link asked at once had the whole wait for its request. */
    let asking: "not_yet" | "at_once" | "late" = "not_yet";
    const settle = (result: SourceLinkResult) => {
      if (!waiting.delete(settle)) {
        return;
      }
      cancelWait();
      // Also lets go of the answer's body, which is never read.
      controller.abort();
      if (Result.isOk(result)) {
        unanswered = 0;
        resolve(result);
        return;
      }
      const { reason } = result.error;
      resolve(failed(reason));
      switch (reason) {
        case "timed_out":
        case "unreachable":
          if (reason === "timed_out" && asking === "late") {
            // Cut short by its wait for a slot: no sign of a silent host.
            return;
          }
          unanswered += 1;
          if (unanswered >= SOURCE_LINKS_UNANSWERED_MAX) {
            close("host_silent");
          }
          return;
        case "no_free_slot":
        case "stopped":
        case "host_silent":
        case "too_many_links":
          return;
        case "unexpected_status":
        case "no_location":
        case "refused_location":
          unanswered = 0;
          return;
        default:
          reason satisfies never;
          panic("Unhandled source link failure");
      }
    };
    const cancelWait = schedule(() => {
      settle(unread(asking === "not_yet" ? "no_free_slot" : "timed_out"));
    }, SOURCE_LINK_WAIT_MS);
    waiting.add(settle);
    let waited = false;
    const done = inSlot(async () => {
      if (waiting.has(settle)) {
        asking = waited ? "late" : "at_once";
        settle(await ask(link, controller.signal));
      }
    });
    // A free slot starts the request before this line.
    waited = true;
    return await Promise.race([promise, done.then(async () => promise)]);
  };

  return {
    get stopped() {
      return closed === "stopped";
    },
    /** Asks at the first read of a link; a later one gets the same outcome. */
    read: async (link: string): Promise<SourceLinkResult> =>
      await outcomes.read(link, async () => await start(link)),
    /** Every link still waiting stays as it is, now. */
    stop: () => {
      close("stopped");
    },
    /** What went unread, or `null`; a stop is the member's, no failure. */
    unread: (): SourceLinksUnreadError | null => {
      const failures = [...counts].filter(([reason]) => reason !== "stopped");
      return failures.length === 0
        ? null
        : new SourceLinksUnreadError({
            counts: Object.fromEntries(failures),
            message: failures
              .map(([reason, count]) => `${reason}=${String(count)}`)
              .join(" "),
          });
    },
  };
};

type Piece = { type: "text" | "link"; text: string };

const TOKEN = /[\w=-]*/uy;
/** After the token: a longer address than the redirect's own. */
const CONTINUES_ADDRESS = /[/?#%&]/u;
/** Before the link: it is a part of another address or word. */
const INSIDE_ADDRESS = /[\dA-Za-z/?#%&=+]$/u;

/**
 * Finds the links in text that comes in chunks. Only text that may still
 * become a link is held; whatever the chunks, the pieces are the same text.
 */
const createLinkScanner = (redirect: string) => {
  let held = "";
  /** The last character passed on. */
  let before = "";

  const heldStart = (text: string) => {
    for (
      let length = Math.min(redirect.length - 1, text.length);
      length > 0;
      length -= 1
    ) {
      if (text.endsWith(redirect.slice(0, length))) {
        return length;
      }
    }
    return 0;
  };

  const scan = (chunk: string, ends: boolean): Piece[] => {
    const text = held + chunk;
    const pieces: Piece[] = [];
    const pass = (type: Piece["type"], from: number, to: number) => {
      if (to > from) {
        pieces.push({ type, text: text.slice(from, to) });
        before = text.slice(to - 1, to);
      }
    };
    held = "";
    let from = 0;
    for (;;) {
      const at = text.indexOf(redirect, from);
      if (at === -1) {
        const holds = ends ? 0 : heldStart(text.slice(from));
        pass("text", from, text.length - holds);
        held = text.slice(text.length - holds);
        return pieces;
      }
      pass("text", from, at);
      TOKEN.lastIndex = at + redirect.length;
      const token = TOKEN.exec(text)?.[0] ?? "";
      const end = at + redirect.length + token.length;
      const fits = end - at <= SOURCE_LINK_MAX_CHARS;
      if (end === text.length && !ends && fits) {
        held = text.slice(at);
        return pieces;
      }
      const isLink =
        fits &&
        token !== "" &&
        !INSIDE_ADDRESS.test(before) &&
        !CONTINUES_ADDRESS.test(text.slice(end, end + 1));
      pass(isLink ? "link" : "text", at, end);
      from = end;
    }
  };

  return {
    get holds() {
      return held !== "";
    },
    push: (chunk: string) => scan(chunk, false),
    /** The text ended: a link that ends it is complete. */
    end: () => {
      const pieces = scan("", true);
      before = "";
      return pieces;
    },
    /** What is held, as it is. */
    release: () => {
      const released = held;
      held = "";
      before = released.slice(-1) || before;
      return released;
    },
  };
};

type Waiting =
  | { type: "event"; event: HarnessEvent }
  | ({ messageId: string } & Piece)
  | { type: "text_end"; messageId: string };

export type SourceLinksOptions = {
  /** What every link of the redirect starts with. */
  redirect: string;
  onBackgroundError: DetachedRejectionSink;
  fetch?: Fetcher;
  schedule?: ScheduleTimeout;
};

/** The turn with the real addresses of its sources in the answer's text. */
export const withSourceLinks = (
  turn: HarnessTurn,
  {
    redirect,
    onBackgroundError,
    fetch: fetcher,
    schedule = scheduleTimeout,
  }: SourceLinksOptions,
): HarnessTurn => {
  const links = createLinkReader({ redirect, fetch: fetcher, schedule });
  const detached = createDetached(onBackgroundError);
  const scanner = createLinkScanner(redirect);
  // In the order they came: a link keeps everything after it waiting.
  const out = createEventQueue<Waiting>();
  /**
   * The message being written, and how much of it has come. One at a time:
   * the lifecycle ends a message before the next and drops what comes late.
   */
  let message: { id: string; length: number } | null = null;
  let cancelHold: (() => void) | null = null;

  const pass = (messageId: string, pieces: readonly Piece[]) => {
    for (const piece of pieces) {
      if (piece.type === "link") {
        // Asked now, while the text before it is still on its way out.
        detached(links.read(piece.text), "acp.source-links");
      }
      out.push({ messageId, ...piece });
    }
  };

  const clearHold = () => {
    cancelHold?.();
    cancelHold = null;
  };

  const release = () => {
    clearHold();
    const text = scanner.release();
    if (message !== null && text !== "") {
      out.push({ type: "text", messageId: message.id, text });
    }
  };

  const write = (messageId: string, chunk: string) => {
    if (message?.id !== messageId) {
      release();
      message = { id: messageId, length: 0 };
    }
    message.length += chunk.length;
    const pieces = scanner.push(chunk);
    pass(messageId, pieces);
    if (links.stopped) {
      release();
      return;
    }
    // Text went on, so what is held now began with this chunk.
    if (pieces.length > 0 || !scanner.holds) {
      clearHold();
    }
    if (scanner.holds) {
      cancelHold ??= schedule(release, SOURCE_LINK_HOLD_MS);
    }
  };

  const take = (event: HarnessEvent) => {
    if (event.type === "text.delta") {
      write(event.messageId, event.delta);
      return;
    }
    if (event.type === "text.completed") {
      const { messageId, text } = event;
      const written = message?.id === messageId ? message.length : 0;
      write(messageId, text.slice(written));
      clearHold();
      pass(messageId, scanner.end());
      message = null;
      out.push({ type: "text_end", messageId });
      return;
    }
    if (event.type === "turn.failed" || event.type === "turn.interrupted") {
      links.stop();
    }
    release();
    out.push({ type: "event", event });
  };

  const readTurn = async () => {
    for await (const event of turn.events) {
      take(event);
    }
  };

  const events = async function* (): AsyncGenerator<HarnessEvent> {
    const reading = Result.tryPromise(readTurn).finally(() => {
      // A stream may end without a terminal event.
      release();
      out.close();
    });
    let written = { id: "", text: "" };
    for await (const item of out.items) {
      switch (item.type) {
        case "event":
          yield item.event;
          break;
        case "text":
        case "link": {
          const delta =
            item.type === "link"
              ? (await links.read(item.text)).unwrapOr(item.text)
              : item.text;
          written = {
            id: item.messageId,
            text: (written.id === item.messageId ? written.text : "") + delta,
          };
          yield { type: "text.delta", messageId: item.messageId, delta };
          break;
        }
        case "text_end":
          yield {
            type: "text.completed",
            messageId: item.messageId,
            text: written.id === item.messageId ? written.text : "",
          };
          break;
        default:
          item satisfies never;
          panic("Unhandled source link item");
      }
    }
    const read = await reading;
    const failures = links.unread();
    if (failures !== null) {
      // The runner logs a background error by its label alone.
      onBackgroundError(failures, `acp.source-links ${failures.message}`);
    }
    if (Result.isError(read)) {
      panic("The turn's events could not be read", read.error);
    }
  };

  const stop = () => {
    links.stop();
    release();
  };

  return {
    events: events(),
    respond: turn.respond,
    steer: turn.steer,
    interrupt: async () => {
      stop();
      await turn.interrupt();
    },
    release: async () => {
      stop();
      return await turn.release();
    },
    dispose: async () => {
      stop();
      await turn.dispose();
    },
    sessionLost: turn.sessionLost,
  };
};
