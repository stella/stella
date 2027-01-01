import { onlineManager } from "@tanstack/react-query";
import { Result } from "better-result";

import { backoffDelay } from "@stll/concurrency/backoff-delay";

import { getCoreTranslator } from "@/i18n/translator";
import {
  hasNoticePlace,
  type PageNotice,
  pageNotices,
} from "@/lib/account/page-notices";
import { installStepWait } from "@/lib/account/step-wait";
import { APIError } from "@/lib/errors/api";
import { AuthClientError } from "@/lib/errors/auth";
import {
  isNativeFetchFailure,
  isNativeFetchTimeout,
} from "@/lib/errors/native-fetch-failure";
import { CriticalQueryTimeoutError } from "@/lib/react-query";

/** A check that takes longer than this says so on the page. */
const SAY_IT_WAITS_MS = 2000;
const ASK_AGAIN_LIMIT = 5;

/** Never the same for two people: a server that is back is not asked by
 *  everybody in the same second. */
const askAgainDelay = (attempt: number) =>
  backoffDelay(attempt, {
    baseMs: 3000,
    factor: 1.5,
    jitter: {
      type: "multiplicative",
      random: Math.random(),
      minFactor: 0.5,
      maxFactor: 1.5,
    },
  });
/** The same for a connection that is back for the whole office. */
const backOnlineDelay = () =>
  backoffDelay(0, {
    baseMs: 2000,
    jitter: { type: "full", random: Math.random() },
  });

const SERVER_ERROR = 500;

/** Why nobody could say whether the step is allowed. Any other failure is an
 *  answer: a refusal is never waited out. */
const unansweredBy = (error: unknown): "connection" | "server" | null => {
  if (
    CriticalQueryTimeoutError.is(error) ||
    isNativeFetchFailure(error) ||
    isNativeFetchTimeout(error)
  ) {
    return "connection";
  }
  if (!APIError.is(error) && !AuthClientError.is(error)) {
    return null;
  }
  if (error.status === 0) {
    return "connection";
  }
  return error.status >= SERVER_ERROR ? "server" : null;
};

/** What the open page holds, and the question it asks before it goes. */
type OpenPage = {
  /** Whether the step that waits goes to another page at all. */
  isLeft: () => boolean;
  holdsWork: () => boolean;
  /** False when the person wants to stay. Ends with the step's signal. */
  askToLeave: (signal: AbortSignal) => Promise<boolean>;
};
let openPage: OpenPage | undefined;

/** Steps whose page the person has agreed to leave. Both guards of a step
 *  share its signal, so the second does not ask again. */
const leftPages = new WeakSet<AbortSignal>();

const showStep = (notice: PageNotice) => pageNotices.setState({ step: notice });

/** Ends with the person's "Try again", a connection that is back, the next
 *  automatic attempt, or another step in place of this one. */
const nextAttempt = async (
  signal: AbortSignal,
  { attempt, title }: { attempt: number; title: string },
) => {
  const t = getCoreTranslator();
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const go = () => resolve(undefined);
  const isAutomatic = attempt < ASK_AGAIN_LIMIT;
  const timers = isAutomatic ? [setTimeout(go, askAgainDelay(attempt))] : [];
  const stopListening = onlineManager.subscribe((isOnline) => {
    if (isOnline) {
      timers.push(setTimeout(go, backOnlineDelay()));
    }
  });
  signal.addEventListener("abort", go, { once: true });
  showStep({
    title,
    description: isAutomatic
      ? t("common.reconnecting")
      : t("common.reconnectFailed"),
    action: { label: t("common.tryAgain"), onClick: go },
  });
  await promise;
  for (const timer of timers) {
    clearTimeout(timer);
  }
  stopListening();
  signal.removeEventListener("abort", go);
  signal.throwIfAborted();
};

/** Asks until somebody answers; `onUnanswered` runs before every wait. */
const askUntilAnswered = async <T>(
  check: () => Promise<T>,
  signal: AbortSignal,
  onUnanswered: () => void,
): Promise<T> => {
  const t = getCoreTranslator();
  for (let attempt = 0; ; attempt += 1) {
    const asked = check();
    const answer = await Result.tryPromise({
      try: async () => await asked,
      catch: (error) => error,
    });
    signal.throwIfAborted();
    const reason = answer.isErr() ? unansweredBy(answer.error) : null;
    if (reason === null || !hasNoticePlace()) {
      // The guard gets the check's own failure, a redirect included.
      return await asked;
    }
    onUnanswered();
    await nextAttempt(signal, {
      attempt,
      title:
        reason === "connection"
          ? t("common.noConnection")
          : t("routeError.title"),
    });
  }
};

/** The person opens the page themselves. The click takes the focus, so a
 *  field that saves as it is left does. */
const openedByPerson = async (signal: AbortSignal) => {
  // Replaced since its answer: nothing would take this notice away again.
  signal.throwIfAborted();
  const t = getCoreTranslator();
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const go = () => resolve(undefined);
  signal.addEventListener("abort", go, { once: true });
  showStep({
    title: t("session.stepReady"),
    description: undefined,
    action: { label: t("common.open"), onClick: go },
  });
  await promise;
  signal.removeEventListener("abort", go);
  signal.throwIfAborted();
};

/** Tells of every change to a text, also one an editor makes by itself. */
const onTyping = (told: () => void, signal: AbortSignal) => {
  const options = { capture: true, signal };
  document.addEventListener("beforeinput", told, options);
  document.addEventListener("input", told, options);
  document.addEventListener("paste", told, options);
  document.addEventListener("drop", told, options);
};

/**
 * Runs the check a step to another page needs. While a page is on screen, a
 * check that gets no answer keeps that page, and the step waits with a notice:
 * failing the guard would take the page away with the text typed in it. The
 * step goes on only with an answer, and a refusal ends it at once.
 *
 * The leave question was asked when the step began. Whoever works on in the
 * open page while the step waits opens the next one themselves, after the
 * question and a new check.
 */
export const holdStepUntilAnswered = async <T>(
  check: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> => {
  // Replaced before it began: nothing would take its notice away again.
  signal.throwIfAborted();
  if (!hasNoticePlace()) {
    return await check();
  }
  const t = getCoreTranslator();
  const step = { hasWaited: false, hasTyped: false };
  const ended = new AbortController();
  onTyping(() => {
    step.hasTyped = true;
  }, ended.signal);
  const waits = setTimeout(() => {
    step.hasWaited = true;
    showStep({ title: t("common.loading"), description: undefined });
  }, SAY_IT_WAITS_MS);
  const stop = () => {
    clearTimeout(waits);
    ended.abort();
    pageNotices.setState({ step: null });
  };
  signal.addEventListener("abort", stop, { once: true });
  const onUnanswered = () => {
    clearTimeout(waits);
    step.hasWaited = true;
  };
  const worksOnPage = () =>
    openPage?.isLeft() !== false &&
    (step.hasTyped ||
      (!leftPages.has(signal) && openPage?.holdsWork() === true));
  try {
    for (;;) {
      const answer = await askUntilAnswered(check, signal, onUnanswered);
      clearTimeout(waits);
      if (!step.hasWaited || !worksOnPage()) {
        return answer;
      }
      await openedByPerson(signal);
      step.hasTyped = false;
      const mayLeave = (await openPage?.askToLeave(signal)) ?? true;
      signal.throwIfAborted();
      if (mayLeave) {
        leftPages.add(signal);
      } else {
        // Kept: the page stays, and the offer with it.
        step.hasTyped = true;
      }
    }
  } finally {
    signal.removeEventListener("abort", stop);
    // Another step in place of this one has its own notice by now.
    if (!signal.aborted) {
      stop();
    }
  }
};

/** Lets steps wait from now on, told of the open page by the router. */
export const connectOpenPage = (page: OpenPage): void => {
  openPage = page;
  installStepWait(holdStepUntilAnswered);
};
