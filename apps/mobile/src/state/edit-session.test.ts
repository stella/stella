import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { STORAGE_FULL_CODE } from "@stll/api-contract/request-delivery";

import {
  acknowledgeViewerEdit,
  transferDocumentEdit,
} from "@/components/document-viewer/edit-transfer";
import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";
import { ExpoFormData } from "@/connection/test-support/expo-form-data";

import { ApiRequestError } from "./api-request";
import type { StreamFetch } from "./chat-stream";
import {
  type EditLeaseLoss,
  foregroundEditLease,
  watchEditLease,
} from "./edit-lease";
import {
  beginEditCheckpoint,
  checkpointEditSession,
  closeEditSession,
  type EditSession,
  finishEditSession,
  openEditSession,
  saveEditCheckpoint,
  sessionTakenOver,
} from "./edit-session";

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const sourceFor = (fetch: Fetch) => {
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    generation: store.generation(),
    store,
  });
};

type Sent = {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Headers;
  readonly body: unknown;
};

const server = (answer: (url: string) => Response) => {
  const sent: Sent[] = [];
  const fetch: Fetch = async (url, init) => {
    sent.push({
      url,
      method: init?.method,
      headers: new Headers(init?.headers),
      body: init?.body,
    });
    return answer(url);
  };
  return { fetch, sent };
};

const TARGET = {
  workspaceId: "matter-1",
  entityId: "entity-1",
  propertyId: "property-1",
} as const;

const EDITING = {
  sessionId: "session-1",
  sessionToken: "t".repeat(64),
  fileName: "Smlouva.docx",
  draft: "clean",
} as const;

// The edited document as the phone hands it over, here under no type: what
// the platform guesses from the name is not what goes up.
const EDITED = new File([new Uint8Array([80, 75, 3, 4])], "edit.docx", {
  type: "",
});

const BUN_FORM_DATA = globalThis.FormData;
beforeEach(() => {
  globalThis.FormData = ExpoFormData;
});
afterEach(() => {
  globalThis.FormData = BUN_FORM_DATA;
});

describe("opening a document for editing", () => {
  test("asks the matter's edit lock for the document's file column and hands back the session and its working copy", async () => {
    const { fetch, sent } = server(() =>
      Response.json({
        baseVersionNumber: 3,
        downloadUrl: "https://storage.example.com/working-copy?signature=abc",
        fileName: "Smlouva.docx",
        fileType: "docx",
        lastCheckpointAt: null,
        resumedFromCheckpoint: false,
        sessionId: "session-1",
        sessionToken: EDITING.sessionToken,
        tookOverExistingSession: false,
      }),
    );

    const result = await openEditSession({
      fetch,
      source: sourceFor(fetch),
      ...TARGET,
    });

    expect(result.unwrap()).toEqual({
      ...EDITING,
      downloadUrl: "https://storage.example.com/working-copy?signature=abc",
      baseVersionNumber: 3,
      newerVersionNumber: null,
    });
    expect(sent.map(({ url, method }) => [method, url])).toEqual([
      [
        "POST",
        "https://stella.example.com/v1/entities/matter-1/desktop-edit-sessions/open",
      ],
    ]);
    expect(JSON.parse(String(sent[0]?.body))).toEqual({
      entityId: "entity-1",
      onExpiry: "finalize",
      propertyId: "property-1",
    });
  });
});

describe("storing a checkpoint", () => {
  test("uploads the edited file with the session token as multipart and takes the rotated token", async () => {
    const { fetch, sent } = server(() =>
      Response.json({ rotatedSessionToken: "r".repeat(64) }),
    );

    const result = await checkpointEditSession({
      fetch,
      source: sourceFor(fetch),
      session: beginEditCheckpoint(EDITING),
      file: EDITED,
    });

    expect(result.unwrap()).toEqual({
      ...EDITING,
      draft: "stored",
      sessionToken: "r".repeat(64),
    });
    const [request] = sent;
    expect(request?.url).toBe(
      "https://stella.example.com/v1/desktop-edit-sessions/session-1/checkpoint",
    );
    // The platform writes the multipart boundary; a JSON type would hide it.
    expect(request?.headers.get("content-type")).toBeNull();
    const form =
      request?.body instanceof ExpoFormData ? request.body : undefined;
    expect([...(form?.keys() ?? [])]).toEqual(["file", "sessionToken"]);
    expect(form?.get("sessionToken")).toBe(EDITING.sessionToken);
    // The document itself goes up, as a Word document, not a stand-in for it.
    const sentFile = form?.part("file");
    expect(sentFile?.name).toBe("edit.docx");
    expect(sentFile?.type).toBe(DOCX_MIME_TYPE);
    expect(await sentFile?.bytes()).toEqual(await EDITED.bytes());
  });

  test("keeps the token when the server does not rotate it", async () => {
    const { fetch } = server(() => Response.json({}));

    const result = await checkpointEditSession({
      fetch,
      source: sourceFor(fetch),
      session: beginEditCheckpoint(EDITING),
      file: EDITED,
    });

    expect(result.unwrap()).toEqual({ ...EDITING, draft: "stored" });
  });

  test.each([
    { status: 409, code: "desktop_edit_session_taken_over", takenOver: true },
    { status: 409, code: undefined, takenOver: false },
    { status: 500, code: undefined, takenOver: false },
    { status: 413, code: undefined, takenOver: false },
  ])(
    "classifies a checkpoint refusal: %o",
    async ({ status, code, takenOver }) => {
      const { fetch } = server(() =>
        Response.json({ message: "refused", code }, { status }),
      );

      const result = await checkpointEditSession({
        fetch,
        source: sourceFor(fetch),
        session: beginEditCheckpoint(EDITING),
        file: EDITED,
      });

      expect(result.isErr() && sessionTakenOver(result.error)).toBe(takenOver);
    },
  );
});

describe("closing the session that owns the working copy", () => {
  const finalizeUrl =
    "https://stella.example.com/v1/desktop-edit-sessions/session-1/finalize";

  test("interruption before a resumed download finishes preserves the draft; Done without typing publishes it", async () => {
    const { fetch, sent } = server((url) =>
      url === finalizeUrl
        ? Response.json({ outcome: "finalized", versionNumber: 4 })
        : Response.json({
            baseVersionNumber: 3,
            downloadUrl: "https://storage.example.com/working-copy",
            fileName: EDITING.fileName,
            newerVersionNumber: 5,
            resumedFromCheckpoint: true,
            sessionId: EDITING.sessionId,
            sessionToken: EDITING.sessionToken,
          }),
    );
    const caller = { fetch, source: sourceFor(fetch) };
    const session = (await openEditSession({ ...caller, ...TARGET })).unwrap();
    expect(session.draft).toBe("stored");
    expect(session.newerVersionNumber).toBe(5);
    expect(
      await closeEditSession({ ...caller, session, reason: "interrupted" }),
    ).toBe("retained");
    expect(sent).toHaveLength(1);
    expect(
      await closeEditSession({ ...caller, session, reason: "finish" }),
    ).toBe("finalized");
    expect(sent).toHaveLength(2);
    expect(sent.at(1)?.url).toBe(finalizeUrl);
    expect(JSON.parse(String(sent.at(1)?.body))).toEqual({
      sessionToken: EDITING.sessionToken,
    });
  });

  test.each([{ reason: "interrupted" }, { reason: "finish" }] as const)(
    "a clean %o closes by token without creating a version",
    async ({ reason }) => {
      const { fetch, sent } = server(() =>
        Response.json({ outcome: "no_changes" }),
      );
      expect(
        await closeEditSession({
          fetch,
          source: sourceFor(fetch),
          session: EDITING,
          reason,
        }),
      ).toBe("no_changes");
      expect(sent).toHaveLength(1);
      expect(sent.at(0)?.url).toBe(finalizeUrl);
      expect(JSON.parse(String(sent.at(0)?.body))).toEqual({
        sessionToken: EDITING.sessionToken,
      });
    },
  );

  test("an acknowledged checkpoint retains its rotated token until Done", async () => {
    const rotatedSessionToken = "r".repeat(64);
    const { fetch, sent } = server((url) =>
      url === finalizeUrl
        ? Response.json({ outcome: "finalized", versionNumber: 4 })
        : Response.json({ rotatedSessionToken }),
    );
    const caller = { fetch, source: sourceFor(fetch) };
    const session = (
      await checkpointEditSession({
        ...caller,
        session: beginEditCheckpoint(EDITING),
        file: EDITED,
      })
    ).unwrap();
    expect(
      await closeEditSession({ ...caller, session, reason: "interrupted" }),
    ).toBe("retained");
    expect(sent).toHaveLength(1);
    expect(
      await closeEditSession({ ...caller, session, reason: "finish" }),
    ).toBe("finalized");
    expect(sent.at(1)?.url).toBe(finalizeUrl);
    expect(JSON.parse(String(sent.at(1)?.body))).toEqual({
      sessionToken: rotatedSessionToken,
    });
  });

  test("an interrupted first checkpoint stays protected through a lost reply", async () => {
    const started = Promise.withResolvers<undefined>();
    const reply = Promise.withResolvers<Response>();
    const requests: string[] = [];
    const fetch: Fetch = async (url) => {
      requests.push(url);
      if (!url.endsWith("/checkpoint")) {
        return Response.json({ outcome: "finalized" });
      }
      started.resolve(undefined);
      return await reply.promise;
    };
    const session = beginEditCheckpoint(EDITING);
    const caller = { fetch, source: sourceFor(fetch), session };
    const upload = checkpointEditSession({ ...caller, file: EDITED });
    await started.promise;
    expect(await closeEditSession({ ...caller, reason: "interrupted" })).toBe(
      "retained",
    );
    reply.resolve(new Response("incomplete", { status: 200 }));
    expect((await upload).isErr()).toBe(true);
    expect(await closeEditSession({ ...caller, reason: "interrupted" })).toBe(
      "retained",
    );
    expect(await closeEditSession({ ...caller, reason: "finish" })).toBe(
      "failed",
    );
    expect(requests).toEqual([
      "https://stella.example.com/v1/desktop-edit-sessions/session-1/checkpoint",
    ]);
  });

  test("a lost clean close reply retires the edit without confirming release", async () => {
    const active = new Set([EDITING.sessionToken]);
    const { fetch, sent } = server(() => {
      active.delete(EDITING.sessionToken);
      throw new TypeError("Connection lost after the server closed the edit");
    });
    const caller = { fetch, source: sourceFor(fetch), session: EDITING };
    expect(await finishEditSession(caller)).toBe("closeUnconfirmed");
    expect(active.size).toBe(0);
    expect(sent.map(({ url }) => url)).toEqual([finalizeUrl, finalizeUrl]);
    for (const { body } of sent) {
      expect(JSON.parse(String(body))).toEqual({
        sessionToken: EDITING.sessionToken,
      });
    }
  });

  test("a finish whose reply is lost learns the stored version", async () => {
    let calls = 0;
    const { fetch, sent } = server(() => {
      calls++;
      if (calls === 1) {
        throw new TypeError("Connection lost after the version was stored");
      }
      return Response.json({ outcome: "finalized" });
    });
    expect(
      await finishEditSession({
        fetch,
        source: sourceFor(fetch),
        session: { ...EDITING, draft: "stored" },
      }),
    ).toBe("finalized");
    expect(sent).toHaveLength(2);
  });

  test("an unconfirmed finish cannot discard stored or uncertain edits", async () => {
    const { fetch, sent } = server(() => Response.json({}, { status: 404 }));
    const caller = { fetch, source: sourceFor(fetch) };
    expect(await finishEditSession({ ...caller, session: EDITING })).toBe(
      "closeUnconfirmed",
    );
    expect(
      await finishEditSession({
        ...caller,
        session: { ...EDITING, draft: "stored" },
      }),
    ).toBe("retryFinish");
    expect(
      await finishEditSession({
        ...caller,
        session: beginEditCheckpoint(EDITING),
      }),
    ).toBe("retryCheckpoint");
    expect(sent.map(({ url }) => url)).toEqual([finalizeUrl, finalizeUrl]);
  });

  test.each([404, 409, 503, 200])(
    "refused or unrecognized close (%i) never falls back to release by target",
    async (status) => {
      const { fetch, sent } = server(() => Response.json({}, { status }));
      expect(
        await closeEditSession({
          fetch,
          source: sourceFor(fetch),
          session: EDITING,
          reason: "finish",
        }),
      ).toBe("failed");
      // Only an answer that says nothing about the work is asked for again.
      expect(sent.map(({ url }) => url)).toEqual(
        status === 503 || status === 200
          ? [finalizeUrl, finalizeUrl]
          : [finalizeUrl],
      );
    },
  );
});

describe("saving after a lost reply", () => {
  const OLDER = new Uint8Array([1]);
  const NEWER = new Uint8Array([2]);
  const refused = (status: number | undefined, code?: string) =>
    Result.err(new ApiRequestError({ message: "refused", status, code }));

  type Answer = Awaited<
    ReturnType<Parameters<typeof saveEditCheckpoint>[0]["send"]>
  >;
  const save = async (
    unanswered: Uint8Array | null,
    bytes: Uint8Array | null,
    answers: Answer[],
  ) => {
    const sent: [string, Uint8Array][] = [];
    const result = await saveEditCheckpoint({
      session: EDITING,
      unanswered,
      bytes,
      send: async (session, upload) => {
        sent.push([session.sessionToken, upload]);
        return answers.shift() ?? panic("Unexpected upload");
      },
    });
    return { result, sent };
  };
  const rotated = (sessionToken: string) =>
    Result.ok({ ...EDITING, sessionToken, draft: "stored" as const });

  test("sends the unanswered bytes first, and newer ones under the recovered token", async () => {
    const { result, sent } = await save(OLDER, NEWER, [
      rotated("recovered"),
      rotated("newest"),
    ]);
    expect(sent).toEqual([
      [EDITING.sessionToken, OLDER],
      ["recovered", NEWER],
    ]);
    expect(result).toMatchObject({
      outcome: "stored",
      session: { sessionToken: "newest" },
    });
  });

  test("keeps the exact bytes of a save that may have been stored", async () => {
    for (const status of [undefined, 408, 503]) {
      const { result } = await save(null, NEWER, [refused(status)]);
      expect(result).toMatchObject({ outcome: "failed", unanswered: NEWER });
    }
    const { result } = await save(null, NEWER, [refused(422)]);
    expect(result).toMatchObject({ outcome: "failed", unanswered: null });
  });

  test("never sends newer bytes while the older ones are unsettled", async () => {
    for (const status of [undefined, 401, 429, 503]) {
      const { result, sent } = await save(OLDER, NEWER, [refused(status)]);
      expect(sent).toHaveLength(1);
      expect(result).toMatchObject({ outcome: "failed", unanswered: OLDER });
    }
  });

  test("lets newer bytes replace ones the server refused for their content", async () => {
    const { result, sent } = await save(OLDER, NEWER, [
      refused(422),
      rotated("newest"),
    ]);
    expect(sent.at(1)).toEqual([EDITING.sessionToken, NEWER]);
    expect(result.outcome).toBe("stored");
  });

  test("a full storage drops nothing: the older bytes may be what filled it", async () => {
    const full = refused(413, STORAGE_FULL_CODE);
    const { result, sent } = await save(OLDER, NEWER, [full]);
    expect(sent).toEqual([[EDITING.sessionToken, OLDER]]);
    expect(result).toMatchObject({ outcome: "storageFull", unanswered: OLDER });

    // Bytes that are too large themselves were never stored.
    const tooLarge = await save(OLDER, null, [refused(413)]);
    expect(tooLarge.result).toMatchObject({
      outcome: "failed",
      unanswered: null,
    });
  });

  test("a real take-over ends the save before newer bytes go out", async () => {
    const { result, sent } = await save(OLDER, NEWER, [
      refused(409, "desktop_edit_session_taken_over"),
    ]);
    expect(sent).toHaveLength(1);
    expect(result).toEqual({ outcome: "takenOver" });
  });
});

describe("foreground document lease", () => {
  const follow = (fetch: StreamFetch) => ({
    fetch,
    source: sourceFor(async () => Response.json({})),
    session: EDITING,
    signal: new AbortController().signal,
    onOpen: () => {},
    onInterrupted: () => {},
    onRequest: () => {},
    wait: async () => {},
  });

  test("only the accepted connection owns edits across checkpoint rotation and backgrounding", async () => {
    const next = {
      ...EDITING,
      sessionToken: "a".repeat(64),
      draft: "stored",
    } as const;
    const accepted: (EditSession | null)[] = [];
    const losses: EditLeaseLoss[] = [];
    for (const session of [EDITING, next]) {
      let current: EditSession = session;
      const response = Promise.withResolvers<Response>();
      const opened = Promise.withResolvers<undefined>();
      const paused = Promise.withResolvers<undefined>();
      const signals: AbortSignal[] = [];
      const foreground = foregroundEditLease({
        source: sourceFor(async () => Response.json({})),
        fetch: async (_url, init) => {
          signals.push(init.signal);
          if (signals.length > 1) {
            return new Response(null, { status: 401 });
          }
          return await response.promise;
        },
        onRequest: () => {},
        session,
        currentSession: () => current,
        onAccepted: (owner) => {
          accepted.push(owner);
          if (owner === null && signals.length === 2) {
            paused.resolve(undefined);
          }
          opened.resolve(undefined);
        },
        onLost: (reason) => {
          losses.push(reason);
        },
        onUnanswered: () => {},
      });
      try {
        foreground.sync("active");
        expect(accepted.at(-1)).not.toBe(session);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            signals.at(0)?.addEventListener("abort", () => {
              controller.close();
            });
          },
        });
        response.resolve(new Response(stream));
        await opened.promise;
        expect(accepted.at(-1)).toBe(session);
        current = beginEditCheckpoint(session);
        foreground.sync("background");
        expect(signals.at(0)?.aborted).toBe(true);
        foreground.sync("active");
        await paused.promise;
        expect(signals).toHaveLength(2);
        expect(accepted.at(-1)).toBeNull();
      } finally {
        foreground.close();
      }
    }
    expect(accepted).toEqual([EDITING, null, null, next, null, null]);
    expect(losses).toEqual([]);
  });

  test("binds the stream to the edit token and offers a takeover without handing off", async () => {
    const requests: string[] = [];
    const at = "2026-01-21T11:00:00.000Z";
    const seen: string[] = [];
    const headers: Parameters<StreamFetch>[1][] = [];
    const frame = JSON.stringify({
      type: "takeover-requested",
      data: { requestedBy: "Alex", requestedAt: at },
    });
    const result = await watchEditLease({
      ...follow(async (url, init) => {
        requests.push(url);
        headers.push(init);
        return requests.length === 1
          ? new Response(`data: ${frame}\n\n`)
          : new Response(null, { status: 409 });
      }),
      onRequest: (requestedAt) => {
        seen.push(requestedAt);
      },
    });
    expect(result).toBe("takenOver");
    expect(seen).toEqual([at]);
    expect(headers.at(0)).toMatchObject({
      method: "GET",
      credentials: "omit",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${EDITING.sessionToken}`,
        Accept: "text/event-stream",
      },
    });

    const endpoint = `${SESSION.serverUrl}/v1/desktop-edit-sessions/session-1/events`;
    expect(requests).toEqual([endpoint, endpoint]);
  });

  test("a rotated token owns the next connection and retires a delayed old refusal", async () => {
    const old = new AbortController();
    const response = Promise.withResolvers<Response>();
    const tokens: Headers[] = [];
    const options = follow(async (_url, init) => {
      tokens.push(new Headers(init.headers));
      return tokens.length === 1
        ? await response.promise
        : new Response(null, { status: 401 });
    });
    const pending = watchEditLease({ ...options, signal: old.signal });
    old.abort();
    const next = { ...EDITING, sessionToken: "a".repeat(64) };
    const expired = await watchEditLease({ ...options, session: next });
    response.resolve(new Response(null, { status: 409 }));
    expect(await pending).toBe("stopped");
    expect(expired).toBe("leaseLost");
    expect(tokens.map((token) => token.get("Authorization"))).toEqual([
      `Bearer ${EDITING.sessionToken}`,
      `Bearer ${next.sessionToken}`,
    ]);
  });

  test("a closed sign-in cannot reconnect with a credential from its old document", async () => {
    let calls = 0;
    let active = true;
    const options = follow(async () => {
      calls++;
      return new Response(null, { status: 503 });
    });
    const result = await watchEditLease({
      ...options,
      source: {
        ...options.source,
        session: () => (active ? SESSION : undefined),
      },
      wait: async () => {
        active = false;
      },
    });
    expect(result).toBe("stopped");
    expect(calls).toBe(1);
  });

  test("a missing upload reply can explain a token change without a takeover", async () => {
    expect(
      await watchEditLease({
        ...follow(async () => new Response(null, { status: 409 })),
        session: beginEditCheckpoint(EDITING),
      }),
    ).toBe("checkpointUnanswered");
  });

  test("an unanswered save pauses typing and is settled, not reported lost", async () => {
    const pending = beginEditCheckpoint(EDITING);
    const settling = Promise.withResolvers<undefined>();
    const accepted: (EditSession | null)[] = [];
    const losses: EditLeaseLoss[] = [];
    const foreground = foregroundEditLease({
      source: sourceFor(async () => Response.json({})),
      fetch: async () => new Response(null, { status: 409 }),
      session: pending,
      currentSession: () => pending,
      onAccepted: (owner) => {
        accepted.push(owner);
      },
      onRequest: () => {},
      onLost: (reason) => {
        losses.push(reason);
      },
      onUnanswered: () => settling.resolve(undefined),
    });
    try {
      foreground.sync("active");
      await settling.promise;
      expect(accepted).toEqual([null]);
      expect(losses).toEqual([]);
    } finally {
      foreground.close();
    }
  });

  test("corrupt UTF-8 cannot turn into a takeover prompt", async () => {
    const encoder = new TextEncoder();
    const corrupt = new Uint8Array([
      ...encoder.encode(
        'data: {"type":"takeover-requested","data":{"requestedBy":"',
      ),
      0xff,
      ...encoder.encode('","requestedAt":"2026-01-21T11:00:00.000Z"}}\n\n'),
    ]);
    const requests: string[] = [];
    let attempts = 0;
    const result = await watchEditLease({
      ...follow(async () => {
        attempts++;
        return attempts === 1
          ? new Response(corrupt)
          : new Response(null, { status: 401 });
      }),
      onRequest: (at) => {
        requests.push(at);
      },
    });
    expect(result).toBe("leaseLost");
    expect(attempts).toBe(2);
    expect(requests).toEqual([]);
  });

  test("bounds reconnects even when the server keeps closing just after accepting", async () => {
    const delays: number[] = [];
    const result = await watchEditLease({
      ...follow(async () => new Response(": connected\n\n")),
      wait: async (delay) => {
        delays.push(delay);
      },
    });
    expect(result).toBe("leaseLost");
    expect(delays).toEqual([1000, 2000, 4000, 8000]);
  });
});

test("an edit opened in the background stays paused until renewed, then expiry preserves a newer unsent save", async () => {
  const { fetch, sent } = server(() =>
    Response.json({ rotatedSessionToken: "a".repeat(64) }),
  );
  const source = sourceFor(fetch);
  const resumed = (
    await checkpointEditSession({
      fetch,
      source,
      session: beginEditCheckpoint(EDITING),
      file: EDITED,
    })
  ).unwrap();
  const states: boolean[] = [];
  const tokens: (string | null)[] = [];
  const awake = Promise.withResolvers<undefined>();
  const denied = Promise.withResolvers<EditLeaseLoss>();
  const refusal = Promise.withResolvers<Response>();
  const connections: AbortSignal[] = [];
  const foreground = foregroundEditLease({
    source,
    session: resumed,
    fetch: async (_url, init) => {
      tokens.push(new Headers(init.headers).get("Authorization"));
      connections.push(init.signal);
      if (connections.length > 1) {
        return await refusal.promise;
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(stream) {
            init.signal.addEventListener("abort", () => {
              stream.close();
            });
          },
        }),
      );
    },
    currentSession: () => resumed,
    onAccepted: (owner) => {
      states.push(owner === null);
      if (owner === resumed) {
        awake.resolve(undefined);
      }
    },
    onLost: denied.resolve,
    onUnanswered: () => {},
    onRequest: () => {},
  });
  try {
    foreground.sync("background");
    expect(states).toEqual([true]);
    expect(tokens).toEqual([]);
    foreground.sync("active");
    await awake.promise;
    expect(states).toEqual([true, false]);

    const slices: [number, string][] = [];
    const receipt = await transferDocumentEdit(
      {
        type: "changed",
        serialize: async () => new Uint8Array([80, 75, 3, 4, 42]).buffer,
      },
      (offset, encoded) => {
        slices.push([offset, encoded]);
      },
    );
    expect(receipt).toEqual({ type: "snapshot", size: 5 });
    foreground.sync("background");
    expect(connections.at(0)?.aborted).toBe(true);
    foreground.sync("active");
    foreground.sync("active");
    expect(states).toEqual([true, false, true]);
    const bearer = `Bearer ${resumed.sessionToken}`;
    expect(tokens).toEqual([bearer, bearer]);
    refusal.resolve(new Response(null, { status: 401 }));
    const loss = await denied.promise;
    expect(loss).toBe("leaseLost");
    expect(states).toEqual([true, false, true]);

    const actions: string[] = [];
    const acknowledged = await acknowledgeViewerEdit({
      receipt,
      slices,
      loss,
      final: true,
      owns: () => true,
      generation: 1,
      dirty: () => 1,
      saved: () => {
        actions.push("saved");
      },
      checkpoint: async () => {
        actions.push("upload");
        return "stored";
      },
      finish: async () => {
        actions.push("publish");
      },
      fail: (reason) => {
        actions.push(reason);
      },
    });
    expect(acknowledged).toBe(false);
    expect(actions).toEqual(["leaseLost"]);
    expect(sent).toHaveLength(1);
  } finally {
    foreground.close();
  }
});
