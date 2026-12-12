import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";

import type { Fetch } from "./http";
import {
  type AccessTokenSource,
  createAccessTokenSource,
  createSessionStore,
  EARLY_REFRESH_MS,
  type SessionGeneration,
  type SessionStore,
  type StoredSession,
} from "./session";

const BASE_SESSION: StoredSession = {
  serverUrl: "https://app.stella.law",
  issuer: "https://app.stella.law/api/auth",
  clientId: "https://app.stella.law/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://app.stella.law/api/auth/oauth2/token",
  resource: "https://app.stella.law/v1",
  signInId: "sign-in-1",
  refreshToken: "rt-0",
  userId: "user-1",
};

type PendingRefresh = {
  refreshId: number;
  presentedToken: string;
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
};

type CallerRecord = {
  callId: number;
  settled: "pending" | "ok" | "signed_out" | "token_error";
  token: string | null;
};

type SessionHarness = {
  nowMs: number;
  stored: StoredSession | null | undefined;
  nextRefreshId: number;
  nextCallId: number;
  nextTokenSeq: number;
  store: SessionStore;
  generation: SessionGeneration;
  source: AccessTokenSource;
  pendingRefreshes: PendingRefresh[];
  maxConcurrentRefreshes: number;
  presentedRefreshTokens: string[];
  callers: CallerRecord[];
  signedOutByUser: boolean;
  clearCallsBeforeSignOut: number;
  externalRotationCount: number;
  clearCalls: number;
  writeCalls: number;
  trackedPromises: Promise<unknown>[];
};

type Act =
  | { op: "requestToken" }
  | { op: "invalidate" }
  | { op: "advanceClock"; ms: number }
  | {
      op: "settleRefresh";
      refreshId: number;
      outcome: "rotate" | "same" | "invalid_grant" | "network";
    }
  | { op: "externalRotate" }
  | { op: "signOut" };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  nowMs: number;
  storedKind: "session" | "tombstone" | "empty";
  storedRefreshToken: string | undefined;
  isCurrent: boolean;
  pendingRefreshIds: number[];
  maxConcurrentRefreshes: number;
  presentedRefreshTokens: string[];
  callers: {
    callId: number;
    settled: "pending" | "ok" | "signed_out" | "token_error";
    token: string | null;
  }[];
  signedOutByUser: boolean;
  clearCallsBeforeSignOut: number;
  externalRotationCount: number;
  clearCalls: number;
  writeCalls: number;
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
};

const extractRefreshToken = (body: BodyInit | null | undefined): string => {
  if (typeof body !== "string") {
    return "";
  }
  const params = new URLSearchParams(body);
  return params.get("refresh_token") ?? "";
};

const sessionHost = host<SessionHarness, Act, Reply, Snap>({
  open: () => {
    const state: Omit<SessionHarness, "store" | "generation" | "source"> = {
      nowMs: 1_000_000,
      stored: { ...BASE_SESSION },
      nextRefreshId: 1,
      nextCallId: 1,
      nextTokenSeq: 1,
      pendingRefreshes: [],
      maxConcurrentRefreshes: 0,
      presentedRefreshTokens: [],
      callers: [],
      signedOutByUser: false,
      clearCallsBeforeSignOut: 0,
      externalRotationCount: 0,
      clearCalls: 0,
      writeCalls: 0,
      trackedPromises: [],
    };

    const store = createSessionStore({
      read: async () => await Promise.resolve(state.stored),
      write: async (session) => {
        state.writeCalls += 1;
        state.stored = { ...session };
        await Promise.resolve();
      },
      prepareClear: async () => {
        state.stored = null;
        await Promise.resolve();
      },
      clear: async () => {
        state.clearCalls += 1;
        state.stored = undefined;
        await Promise.resolve();
      },
    });
    const generation = store.generation();

    const fakeFetch: Fetch = async (_url, init) => {
      const refreshId = state.nextRefreshId++;
      const presentedToken = extractRefreshToken(init?.body);
      state.presentedRefreshTokens.push(presentedToken);
      return await new Promise<Response>((resolve, reject) => {
        state.pendingRefreshes.push({
          refreshId,
          presentedToken,
          resolve,
          reject,
        });
        if (state.pendingRefreshes.length > state.maxConcurrentRefreshes) {
          state.maxConcurrentRefreshes = state.pendingRefreshes.length;
        }
      });
    };

    const source = createAccessTokenSource({
      fetch: fakeFetch,
      generation,
      initialAccess: {
        token: "at-0",
        expiresAt: state.nowMs + EARLY_REFRESH_MS + 10_000,
      },
      now: () => state.nowMs,
      session: { ...BASE_SESSION },
      store,
    });

    const h: SessionHarness = {
      get nowMs() {
        return state.nowMs;
      },
      set nowMs(v: number) {
        state.nowMs = v;
      },
      get stored() {
        return state.stored;
      },
      set stored(v: StoredSession | null | undefined) {
        state.stored = v;
      },
      get nextRefreshId() {
        return state.nextRefreshId;
      },
      set nextRefreshId(v: number) {
        state.nextRefreshId = v;
      },
      get nextCallId() {
        return state.nextCallId;
      },
      set nextCallId(v: number) {
        state.nextCallId = v;
      },
      get nextTokenSeq() {
        return state.nextTokenSeq;
      },
      set nextTokenSeq(v: number) {
        state.nextTokenSeq = v;
      },
      store,
      generation,
      source,
      pendingRefreshes: state.pendingRefreshes,
      get maxConcurrentRefreshes() {
        return state.maxConcurrentRefreshes;
      },
      set maxConcurrentRefreshes(v: number) {
        state.maxConcurrentRefreshes = v;
      },
      presentedRefreshTokens: state.presentedRefreshTokens,
      callers: state.callers,
      get signedOutByUser() {
        return state.signedOutByUser;
      },
      set signedOutByUser(v: boolean) {
        state.signedOutByUser = v;
      },
      get clearCallsBeforeSignOut() {
        return state.clearCallsBeforeSignOut;
      },
      set clearCallsBeforeSignOut(v: number) {
        state.clearCallsBeforeSignOut = v;
      },
      get externalRotationCount() {
        return state.externalRotationCount;
      },
      set externalRotationCount(v: number) {
        state.externalRotationCount = v;
      },
      get clearCalls() {
        return state.clearCalls;
      },
      set clearCalls(v: number) {
        state.clearCalls = v;
      },
      get writeCalls() {
        return state.writeCalls;
      },
      set writeCalls(v: number) {
        state.writeCalls = v;
      },
      trackedPromises: state.trackedPromises,
    };

    return h;
  },
  act: async (h, a) => {
    if (a.op === "requestToken") {
      const callId = h.nextCallId++;
      const record: CallerRecord = { callId, settled: "pending", token: null };
      h.callers.push(record);
      h.trackedPromises.push(
        h.source.accessToken().then((res) => {
          if (res.isOk()) {
            record.settled = "ok";
            record.token = res.value;
          } else if (res.error._tag === "SignedOutError") {
            record.settled = "signed_out";
          } else {
            record.settled = "token_error";
          }
          return true;
        }),
      );
      await flushMicrotasks();
      return { op: "requestToken", ok: true };
    }

    if (a.op === "invalidate") {
      h.source.invalidate();
      await flushMicrotasks();
      return { op: "invalidate", ok: true };
    }

    if (a.op === "advanceClock") {
      h.nowMs += a.ms;
      await flushMicrotasks();
      return { op: "advanceClock", ok: true };
    }

    if (a.op === "externalRotate") {
      if (h.stored === undefined || h.stored === null) {
        return { op: "externalRotate", ok: false };
      }
      const seq = h.nextTokenSeq++;
      h.externalRotationCount += 1;
      h.stored = { ...h.stored, refreshToken: `rt-ext-${seq}` };
      await flushMicrotasks();
      return { op: "externalRotate", ok: true };
    }

    if (a.op === "signOut") {
      if (h.signedOutByUser) {
        return { op: "signOut", ok: false };
      }
      h.clearCallsBeforeSignOut = h.clearCalls;
      h.signedOutByUser = true;
      await h.store.begin().clear();
      await flushMicrotasks();
      return { op: "signOut", ok: true };
    }

    const idx = h.pendingRefreshes.findIndex(
      (r) => r.refreshId === a.refreshId,
    );
    if (idx === -1) {
      return { op: "settleRefresh", ok: false };
    }
    const [req] = h.pendingRefreshes.splice(idx, 1);
    if (req === undefined) {
      return { op: "settleRefresh", ok: false };
    }
    if (a.outcome === "network") {
      req.reject(new TypeError("offline"));
    } else if (a.outcome === "invalid_grant") {
      req.resolve(Response.json({ error: "invalid_grant" }, { status: 400 }));
    } else {
      const seq = h.nextTokenSeq++;
      const nextRt =
        a.outcome === "rotate" ? `rt-rot-${seq}` : req.presentedToken;
      req.resolve(
        Response.json({
          access_token: `at-${seq}`,
          expires_in: 120,
          refresh_token: nextRt,
          token_type: "Bearer",
        }),
      );
    }
    await flushMicrotasks();
    return { op: "settleRefresh", ok: true };
  },
  observe: (h) => {
    let storedKind: Snap["storedKind"] = "session";
    if (h.stored === undefined) {
      storedKind = "empty";
    } else if (h.stored === null) {
      storedKind = "tombstone";
    }
    return {
      nowMs: h.nowMs,
      storedKind,
      storedRefreshToken: h.stored?.refreshToken,
      isCurrent: h.store.isCurrent(h.generation),
      pendingRefreshIds: h.pendingRefreshes.map((r) => r.refreshId),
      maxConcurrentRefreshes: h.maxConcurrentRefreshes,
      presentedRefreshTokens: [...h.presentedRefreshTokens],
      callers: h.callers.map((c) => ({ ...c })),
      signedOutByUser: h.signedOutByUser,
      clearCallsBeforeSignOut: h.clearCallsBeforeSignOut,
      externalRotationCount: h.externalRotationCount,
      clearCalls: h.clearCalls,
      writeCalls: h.writeCalls,
    };
  },
  close: async (h) => {
    for (const r of [...h.pendingRefreshes]) {
      r.reject(new TypeError("closed"));
    }
    h.pendingRefreshes.length = 0;
    await flushMicrotasks();
  },
});

export default test<
  Act,
  Record<string, never>,
  { session: typeof sessionHost }
>({
  id: "mobile-session-token-source",
  maxSteps: 16,
  concurrency: 3,
  hosts: { session: sessionHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.session;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "requestToken" }, 4),
      choice<Act>({ op: "invalidate" }, 2),
      choice<Act>({ op: "advanceClock", ms: 70_000 }, 2),
      choice<Act>({ op: "externalRotate" }, 2),
    ];
    for (const refreshId of snap.pendingRefreshIds) {
      out.push(
        choice<Act>({ op: "settleRefresh", refreshId, outcome: "rotate" }, 3),
      );
      out.push(
        choice<Act>({ op: "settleRefresh", refreshId, outcome: "same" }, 2),
      );
      out.push(
        choice<Act>(
          { op: "settleRefresh", refreshId, outcome: "invalid_grant" },
          2,
        ),
      );
      out.push(
        choice<Act>({ op: "settleRefresh", refreshId, outcome: "network" }, 2),
      );
    }
    if (!snap.signedOutByUser) {
      out.push(choice<Act>({ op: "signOut" }, 1));
    }
    return out;
  },
  act(w, a) {
    w.hosts.session.send(a);
  },
  check(w) {
    const snap = w.snapshots.session;

    // Singleflight: never run more than one OAuth token refresh concurrently.
    assert(
      snap.maxConcurrentRefreshes <= 1,
      "singleflight-refresh",
      `saw ${snap.maxConcurrentRefreshes} concurrent refreshes`,
    );

    // When no refresh is pending, no caller may remain dangling.
    if (snap.pendingRefreshIds.length === 0) {
      const pendingCallers = snap.callers.filter(
        (c) => c.settled === "pending",
      ).length;
      expect(pendingCallers, "no-dangling-callers").toEqual(0);
    }

    // After signOut, store.isCurrent is false, credentials are fully deleted (not left as tombstone), and signOut ran its own clear().
    if (snap.signedOutByUser) {
      expect(snap.isCurrent, "signed-out-not-current").toEqual(false);
      expect(snap.storedKind, "signed-out-completed-deletion").toEqual("empty");
      expect(snap.storedRefreshToken, "signed-out-clears-credentials").toEqual(
        undefined,
      );
      assert(
        snap.clearCalls > snap.clearCallsBeforeSignOut,
        "signed-out-ran-own-clear",
        `expected clearCalls (${snap.clearCalls}) > clearCallsBeforeSignOut (${snap.clearCallsBeforeSignOut})`,
      );
    }
  },
});
