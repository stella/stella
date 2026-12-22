import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import { panic } from "better-result";

import type { Timer } from "@/connection/deadline";
import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import type { AccessTokenSource, StoredSession } from "@/connection/session";
import { signOutSession } from "@/connection/session-actions";
import { createSessionEndings } from "@/connection/session-end";

import { createPushRegistration } from "./push-devices";
import type { PushAddress, PushRegistration } from "./push-devices";

const SESSION: StoredSession = {
  signInId: "sign-in-1",
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const ADDRESS: PushAddress = {
  token: "abc123",
  environment: "production",
  bundleId: "app.example.stella",
  appVersion: "1.0.0",
};

type Locale = "en" | "cs";

/** The longest a sign-out may wait on this phone's registration. */
const SIGN_OUT_LIMIT_MS = 5000;

const CLOCK_STEP_MS = 500;

type PendingLookup = {
  readonly id: number;
  /** Whether the sign-out asked, rather than a registration. */
  readonly forSignOut: boolean;
  readonly answer: (device: PushAddress | null) => void;
};

type PendingRequest = {
  readonly id: number;
  /** The language a registration carries; null for a removal. */
  readonly locale: string | null;
  readonly answer: (response: Response) => void;
  readonly drop: () => void;
};

/** Where the sign-in is: signed in, signing out, or signed out. */
type SignIn = "active" | "ending" | "ended";

type Keychain = "clears" | "keeps";

type Harness = {
  nextId: number;
  now: number;
  readonly timers: Set<{ readonly at: number; readonly fire: () => void }>;
  readonly registration: PushRegistration;
  /** Signs out as the app does, joining a sign-out under way. */
  readonly signOut: () => Promise<unknown>;
  /** Whether the keychain gives the session up when a sign-out clears it. */
  keychain: Keychain;
  /** When the first sign-out still under way began. */
  endingSince: number | null;
  /** Whether the last removal ran out of time, so the row may remain. */
  removalGivenUp: boolean;
  readonly lookups: PendingLookup[];
  readonly requests: PendingRequest[];
  /** The language of the server's row for this phone; null without one. */
  row: string | null;
  signIn: SignIn;
  locale: Locale;
  stop: () => void;
  returnToApp: () => void;
  /** Whether the app came back since the running attempt began. */
  returned: boolean;
  /** Whether the last answer of the lookup or the server was a failure. */
  lastFailed: boolean;
  maxRequests: number;
  /** Failures after which the return owed a retry that never came. */
  droppedReturns: number;
  /** Whether each lookup asked the person, and how many starts there were. */
  readonly asked: boolean[];
  starts: number;
};

type Act =
  | { op: "changeLanguage"; locale: Locale }
  | { op: "returnToApp" }
  | { op: "signOut" }
  | { op: "setKeychain"; keychain: Keychain }
  | { op: "wait"; ms: number }
  | { op: "answerLookup"; id: number; allowed: boolean }
  | {
      op: "answerRequest";
      id: number;
      /** `lost`: the server did it, and the phone never heard. */
      outcome: "done" | "refused" | "lost";
    };

type Reply = { op: Act["op"] };

type Snap = {
  keychain: Keychain;
  signOutMs: number;
  removalGivenUp: boolean;
  lookupIds: number[];
  requests: { id: number; locale: string | null }[];
  row: string | null;
  signIn: SignIn;
  locale: Locale;
  lastFailed: boolean;
  maxRequests: number;
  droppedReturns: number;
  asked: boolean[];
  starts: number;
};

const flushMicrotasks = async () => {
  for (let turn = 0; turn < 50; turn += 1) {
    await Promise.resolve();
  }
};

const localeOf = (body: BodyInit | null | undefined): string => {
  const parsed: unknown = typeof body === "string" ? JSON.parse(body) : null;
  return typeof parsed === "object" &&
    parsed !== null &&
    "locale" in parsed &&
    typeof parsed.locale === "string"
    ? parsed.locale
    : "";
};

const start = (h: Harness) => {
  h.starts += 1;
  h.stop = h.registration.start({
    locale: h.locale,
    onForeground: (listener) => {
      h.returnToApp = listener;
      return () => {
        h.returnToApp = () => undefined;
      };
    },
  });
};

const openHarness = async (): Promise<Harness> => {
  const lookups: PendingLookup[] = [];
  const requests: PendingRequest[] = [];
  const asked: boolean[] = [];
  let stored: StoredSession | null | undefined = SESSION;
  const store = createSessionStore({
    read: async () => await Promise.resolve(stored),
    write: async (session) => {
      await Promise.resolve();
      stored = session;
    },
    prepareClear: async () => {
      await Promise.resolve();
      if (h.keychain === "keeps") {
        await Promise.reject(new TypeError("keychain locked"));
      }
      stored = null;
    },
    clear: async () => {
      await Promise.resolve();
      stored = undefined;
    },
  });
  const fetch: Fetch = async (_input, init) =>
    await new Promise<Response>((resolve, reject) => {
      const id = h.nextId++;
      const locale = init?.method === "PUT" ? localeOf(init.body) : null;
      requests.push({
        id,
        locale,
        answer: resolve,
        drop: () => {
          reject(new TypeError("offline"));
        },
      });
      h.maxRequests = Math.max(h.maxRequests, requests.length);
      // The model's server never sees a cancelled request.
      init?.signal?.addEventListener("abort", () => {
        if (take(requests, id) === undefined) {
          return;
        }
        h.lastFailed = true;
        h.returned = false;
        h.removalGivenUp ||= locale === null;
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  const timers: Harness["timers"] = new Set();
  const timer: Timer = (ms, fire) => {
    const entry = { at: h.now + ms, fire };
    timers.add(entry);
    return () => {
      timers.delete(entry);
    };
  };
  const endings = createSessionEndings();
  const source: AccessTokenSource = createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    generation: store.generation(),
    store,
  });
  const registration = createPushRegistration({
    currentDevice: async ({ ask }) =>
      await new Promise<PushAddress | null>((resolve) => {
        asked.push(ask);
        lookups.push({
          id: h.nextId++,
          forSignOut: h.signIn === "ending",
          answer: resolve,
        });
      }),
    fetch,
    source,
    timer,
  });
  const h: Harness = {
    nextId: 0,
    now: 0,
    timers,
    registration,
    signOut: async () =>
      await endings.run(
        source,
        async () =>
          await signOutSession({
            store,
            session: source.session(),
            beforeEnd: async () => {
              await registration.end();
            },
            revoke: async () => {
              await Promise.resolve();
            },
            publish: () => {
              h.signIn = "ended";
              h.stop();
            },
            kept: () => {
              h.signIn = "active";
              h.returned = false;
              endings.kept(source);
              registration.resume();
            },
          }),
      ),
    keychain: "clears",
    endingSince: null,
    removalGivenUp: false,
    lookups,
    requests,
    row: null,
    signIn: "active",
    locale: "en",
    stop: () => undefined,
    returnToApp: () => undefined,
    returned: false,
    lastFailed: false,
    maxRequests: 0,
    droppedReturns: 0,
    asked,
    starts: 0,
  };
  start(h);
  await flushMicrotasks();
  return h;
};

const take = <T extends { readonly id: number }>(
  pending: T[],
  id: number,
): T | undefined => {
  const index = pending.findIndex((entry) => entry.id === id);
  return index === -1 ? undefined : pending.splice(index, 1).at(0);
};

/** Records how an attempt went, and whether a return meanwhile was heeded. */
const settled = async (h: Harness, failed: boolean) => {
  const owed =
    failed && h.returned && h.signIn === "active" && h.row !== h.locale;
  h.lastFailed = failed;
  await flushMicrotasks();
  if (owed && h.lookups.length === 0) {
    h.droppedReturns += 1;
  }
  if (h.requests.length === 0) {
    h.returned = false;
  }
};

const pushHost = host<Harness, Act, Reply, Snap>({
  open: openHarness,
  act: async (h, a) => {
    switch (a.op) {
      case "changeLanguage":
        // The settings can change the language only while signed in.
        if (h.signIn !== "ended") {
          h.locale = a.locale;
          h.stop();
          start(h);
        }
        break;
      case "returnToApp":
        h.returned = h.lookups.length + h.requests.length > 0;
        h.returnToApp();
        break;
      case "signOut":
        if (h.signIn !== "ended") {
          h.signIn = "ending";
          h.endingSince ??= h.now;
          void h.signOut().then(() => {
            h.endingSince = null;
            return undefined;
          });
        }
        break;
      case "setKeychain":
        h.keychain = a.keychain;
        break;
      case "wait":
        for (const end = h.now + a.ms; h.now < end;) {
          h.now += CLOCK_STEP_MS;
          for (const entry of [...h.timers].filter(({ at }) => at <= h.now)) {
            h.timers.delete(entry);
            entry.fire();
          }
          await flushMicrotasks();
        }
        break;
      case "answerLookup": {
        const lookup = take(h.lookups, a.id);
        if (lookup !== undefined) {
          lookup.answer(a.allowed ? ADDRESS : null);
          if (!lookup.forSignOut) {
            await settled(h, !a.allowed);
          }
        }
        break;
      }
      case "answerRequest": {
        const request = take(h.requests, a.id);
        if (request !== undefined) {
          if (a.outcome !== "refused") {
            h.row = request.locale;
            h.removalGivenUp = false;
          }
          if (a.outcome === "lost") {
            request.drop();
          } else {
            request.answer(
              a.outcome === "done"
                ? Response.json({})
                : Response.json({}, { status: 503 }),
            );
          }
          await settled(h, a.outcome !== "done");
        }
        break;
      }
      default:
        a satisfies never;
        return panic("unknown action");
    }
    await flushMicrotasks();
    return { op: a.op };
  },
  observe: (h) => ({
    lookupIds: h.lookups.map(({ id }) => id),
    requests: h.requests.map(({ id, locale }) => ({ id, locale })),
    row: h.row,
    signIn: h.signIn,
    keychain: h.keychain,
    signOutMs: h.endingSince === null ? 0 : h.now - h.endingSince,
    removalGivenUp: h.removalGivenUp,
    locale: h.locale,
    lastFailed: h.lastFailed,
    maxRequests: h.maxRequests,
    droppedReturns: h.droppedReturns,
    asked: [...h.asked],
    starts: h.starts,
  }),
  close: async (h) => {
    h.stop();
    for (const lookup of h.lookups.splice(0)) {
      lookup.answer(null);
    }
    for (const request of h.requests.splice(0)) {
      request.drop();
    }
    await flushMicrotasks();
  },
});

export default test<Act, Record<string, never>, { push: typeof pushHost }>({
  id: "mobile-push-registration",
  maxSteps: 24,
  hosts: { push: pushHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.push;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "changeLanguage", locale: "en" }, 1),
      choice<Act>({ op: "changeLanguage", locale: "cs" }, 1),
      choice<Act>({ op: "returnToApp" }, 3),
      choice<Act>({ op: "wait", ms: 1000 }, 1),
      choice<Act>({ op: "wait", ms: SIGN_OUT_LIMIT_MS }, 1),
      choice<Act>(
        {
          op: "setKeychain",
          keychain: snap.keychain === "keeps" ? "clears" : "keeps",
        },
        2,
      ),
    ];
    // Offered while one is under way too: two buttons can both sign out.
    if (snap.signIn !== "ended") {
      out.push(choice<Act>({ op: "signOut" }, 2));
    }
    for (const id of snap.lookupIds) {
      out.push(choice<Act>({ op: "answerLookup", id, allowed: true }, 5));
      out.push(choice<Act>({ op: "answerLookup", id, allowed: false }, 1));
    }
    for (const { id, locale } of snap.requests) {
      out.push(choice<Act>({ op: "answerRequest", id, outcome: "done" }, 4));
      // A removal is best effort; the model follows one the server gets.
      if (locale !== null) {
        out.push(
          choice<Act>({ op: "answerRequest", id, outcome: "refused" }, 1),
          choice<Act>({ op: "answerRequest", id, outcome: "lost" }, 1),
        );
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.push.send(a);
  },
  check(w) {
    const snap = w.snapshots.push;
    if (snap.signIn === "ended") {
      expect(snap.requests, "nothing-sent-after-sign-out").toEqual([]);
      if (!snap.removalGivenUp) {
        expect(snap.row, "signed-out-phone-is-removed").toEqual(null);
      }
    }
    assert(
      snap.signOutMs < SIGN_OUT_LIMIT_MS,
      "a-sign-out-ends-in-time",
      "a sign-out still waits past its deadline",
    );
    expect(snap.maxRequests <= 1, "one-request-at-a-time").toEqual(true);
    expect(snap.droppedReturns, "a-return-is-retried").toEqual(0);
    const idle = snap.lookupIds.length === 0 && snap.requests.length === 0;
    if (snap.signIn === "active" && idle && !snap.lastFailed) {
      expect(snap.row, "registered-in-the-current-language").toEqual(
        snap.locale,
      );
    }
    assert(
      snap.asked.filter(Boolean).length <= snap.starts,
      "only-a-start-asks",
      "coming back to the app asked the person for leave",
    );
  },
});
