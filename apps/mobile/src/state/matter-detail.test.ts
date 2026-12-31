import { describe, expect, test } from "bun:test";
import { ok } from "node:assert";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import { createPutIntent, needsConsent } from "./api-request";
import {
  addMatterMember,
  addMatterParty,
  archiveMatter,
  deleteMatter,
  duplicateMatter,
  listMatterParties,
  matterChangeBody,
  matterNumberHint,
  readMatter,
  readMatterEndingText,
  readMatterNumbering,
  removeMatterMember,
  removeMatterParty,
  unarchiveMatter,
  updateMatter,
} from "./matter-detail";
import {
  type MatterDrafts,
  matterFieldValues,
  settleMatterField,
} from "./matter-fields";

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

type Call = {
  readonly route: string;
  readonly idempotencyKey: string | null;
  readonly body: unknown;
};

/** A server answering every API call with `respond`, recording each call. */
const server = (respond: (call: Call) => Response | Promise<Response>) => {
  const calls: Call[] = [];
  const fetch: Fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const call = {
      route: `${init?.method ?? "GET"} ${input.replace(SESSION.serverUrl, "")}`,
      idempotencyKey: headers.get("idempotency-key"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return respond(call);
  };
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  const source = createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    generation: store.generation(),
    store,
  });
  return { calls, request: { fetch, matterId: "matter/1", source } };
};

const MATTER = {
  id: "matter/1",
  name: "Harbor lease renewal",
  reference: "2026/014",
  color: null,
  status: "active",
  leadUserId: null,
  clientId: "contact-1",
  client: {
    id: "contact-1",
    type: "organization",
    displayName: "Harbor Holdings",
    color: null,
  },
  stampedVersionCount: 2,
  organizationId: "org-1",
};

describe("reading a matter", () => {
  test("reads its own route and keeps what the info screen shows", async () => {
    const { calls, request } = server(() => Response.json(MATTER));
    const read = await readMatter(request);
    expect(read.isOk() ? read.value : read.error).toEqual({
      id: "matter/1",
      name: "Harbor lease renewal",
      reference: "2026/014",
      color: null,
      status: "active",
      leadUserId: null,
      client: {
        id: "contact-1",
        type: "organization",
        displayName: "Harbor Holdings",
      },
      stampedVersionCount: 2,
    });
    expect(calls.map(({ route }) => route)).toEqual([
      "GET /v1/workspaces/matter%2F1",
    ]);
  });

  test("a status this build does not know is an error, not a guess", async () => {
    const { request } = server(() =>
      Response.json({ ...MATTER, status: "frozen" }),
    );
    const read = await readMatter(request);
    expect(read.isErr() ? read.error._tag : read.value).toBe("ApiRequestError");
  });
});

describe("changing a matter", () => {
  test("each change sends only its own field", () => {
    expect(matterChangeBody({ type: "name", value: "Lease" })).toEqual({
      name: "Lease",
    });
    expect(matterChangeBody({ type: "reference", value: "2026/015" })).toEqual({
      reference: "2026/015",
    });
    expect(matterChangeBody({ type: "leadUserId", value: null })).toEqual({
      leadUserId: null,
    });
  });

  test("a new client names the one it replaces, null for a personal matter", () => {
    expect(
      matterChangeBody({
        type: "clientId",
        value: "contact-2",
        expectedClientId: null,
      }),
    ).toEqual({ clientId: "contact-2", expectedClientId: null });
  });

  test("goes to the matter's own route", async () => {
    const { calls, request } = server(() => Response.json({}));
    const updated = await updateMatter({
      ...request,
      change: { type: "name", value: "Lease" },
    });
    expect(updated.isOk()).toBe(true);
    expect(calls).toEqual([
      {
        route: "POST /v1/workspaces/matter%2F1",
        idempotencyKey: null,
        body: { name: "Lease" },
      },
    ]);
  });

  test("a sign-in from before the app asked for the scope asks for consent", async () => {
    const { request } = server(
      () =>
        new Response(null, {
          status: 403,
          headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope"' },
        }),
    );
    const added = await addMatterMember({ ...request, userId: "user-2" });
    expect(added.isErr() && needsConsent(added.error)).toBe(true);
  });

  test("a refusal keeps the server's reason for the notice", async () => {
    const { request } = server(() =>
      Response.json(
        { message: "Cannot remove the last member" },
        { status: 400 },
      ),
    );
    const removed = await removeMatterMember({ ...request, userId: "user-1" });
    expect(
      removed.isErr() && removed.error._tag === "ApiRequestError"
        ? removed.error.detail
        : undefined,
    ).toBe("Cannot remove the last member");
  });
});

describe("the whole matter", () => {
  test("archive, unarchive, duplicate and delete use the web's routes", async () => {
    const { calls, request } = server(({ route }) =>
      route.endsWith("/duplicate")
        ? Response.json({ workspaceId: "matter-2" })
        : Response.json({ success: true }),
    );
    await archiveMatter(request);
    await unarchiveMatter(request);
    const copy = await duplicateMatter({ ...request, includeContent: true });
    await deleteMatter({ ...request, confirmedUnsavedText: undefined });
    expect(copy.isOk() ? copy.value : copy.error).toBe("matter-2");
    expect(calls).toEqual([
      {
        route: "POST /v1/workspaces/matter%2F1/archive",
        idempotencyKey: null,
        body: {},
      },
      {
        route: "POST /v1/workspaces/matter%2F1/unarchive",
        idempotencyKey: null,
        body: {},
      },
      {
        route: "POST /v1/workspaces/matter%2F1/duplicate",
        idempotencyKey: null,
        body: { includeContent: true },
      },
      {
        route: "DELETE /v1/workspaces/matter%2F1",
        idempotencyKey: null,
        body: undefined,
      },
    ]);
  });
});

describe("the question before a matter is deleted", () => {
  const CHANGES = {
    confirmation: "first",
    documents: 2,
    kept: { own: false, names: [], others: 0 },
    keptDays: 30,
    lost: { own: true, names: ["Eva Nova"], others: 1 },
  };

  test("asks about the matter and keeps whose changes would go", async () => {
    const { calls, request } = server(() =>
      Response.json({ endingText: CHANGES }),
    );
    const read = await readMatterEndingText(request);
    expect(read.isOk() ? read.value : read.error).toEqual({
      confirmation: "first",
      documents: 2,
      lost: { own: true, names: ["Eva Nova"], others: 1 },
    });
    expect(calls.map(({ route, body }) => [route, body])).toEqual([
      ["POST /v1/entities/matter%2F1/ending-text", { type: "matter" }],
    ]);
  });

  test("an unreadable answer is a failure, never 'no changes'", async () => {
    const { request } = server(() => Response.json({}));
    const read = await readMatterEndingText(request);
    expect(read.isErr() ? read.error._tag : read.value).toBe("ApiRequestError");
  });

  test("the answer goes along, and only this refusal asks again", async () => {
    const refusals = ["unsaved_text_would_end", "matter_under_hold"];
    const { calls, request } = server(() => {
      const code = refusals.shift();
      return code === undefined
        ? Response.json({})
        : Response.json({ message: "Not deleted", code }, { status: 409 });
    });
    const confirmed = { ...request, confirmedUnsavedText: "first" };
    const first = await deleteMatter(confirmed);
    const second = await deleteMatter(confirmed);
    const third = await deleteMatter(confirmed);
    expect(first.isOk() ? first.value : first.error).toBe("ask-again");
    expect(second.isErr() ? second.error._tag : second.value).toBe(
      "ApiRequestError",
    );
    expect(third.isOk() ? third.value : third.error).toBe("deleted");
    expect(calls.at(0)).toMatchObject({
      route: "DELETE /v1/workspaces/matter%2F1",
      body: { confirmedUnsavedText: "first" },
    });
  });
});

describe("members and parties", () => {
  test("a member goes on by id and comes off by their own route", async () => {
    const { calls, request } = server(() => Response.json({ id: "row-1" }));
    await addMatterMember({ ...request, userId: "user-2" });
    await removeMatterMember({ ...request, userId: "user-2" });
    expect(calls.map(({ route, body }) => [route, body])).toEqual([
      ["PUT /v1/workspaces/matter%2F1/members", { userId: "user-2" }],
      ["DELETE /v1/workspaces/matter%2F1/members/user-2", undefined],
    ]);
  });

  test("a party is linked once under its request id, and unlinked by its link", async () => {
    const { calls, request } = server(() => Response.json({ id: "link-1" }));
    await addMatterParty({
      ...request,
      contactId: "contact-9",
      intent: createPutIntent(() => "request-1"),
      role: "opposing_party",
    });
    await removeMatterParty({ ...request, partyId: "link-1" });
    expect(calls).toEqual([
      {
        route: "PUT /v1/workspaces/matter%2F1/contacts",
        idempotencyKey: "request-1",
        body: { contactId: "contact-9", role: "opposing_party" },
      },
      {
        route: "DELETE /v1/workspaces/matter%2F1/contacts/link-1",
        idempotencyKey: null,
        body: undefined,
      },
    ]);
  });

  test("the parties list keeps each contact in its role", async () => {
    const { request } = server(() =>
      Response.json({
        contacts: [
          {
            id: "link-1",
            workspaceId: "matter/1",
            contactId: "contact-9",
            role: "judge",
            isPrimary: false,
            notes: null,
            contact: {
              id: "contact-9",
              type: "person",
              displayName: "Judge Novák",
              color: null,
            },
          },
        ],
        overflow: false,
      }),
    );
    const parties = await listMatterParties(request);
    expect(parties.isOk() ? parties.value : parties.error).toEqual([
      {
        id: "link-1",
        role: "judge",
        contact: {
          id: "contact-9",
          type: "person",
          displayName: "Judge Novák",
        },
      },
    ]);
  });
});

describe("the matter-number convention", () => {
  const NUMBERING = { pattern: "{YYYY}/{SEQ}", padding: 3 };
  // Noon UTC on 2 March 2026: the same calendar year in the zone used here.
  const AT = {
    now: new Date("2026-03-02T12:00:00Z"),
    timeZone: "Europe/Prague",
  };

  test("reads only the pattern and padding, from its own route", async () => {
    const { calls, request } = server(() =>
      Response.json({
        matterNumberPattern: "{YYYY}/{SEQ}",
        matterNumberPadding: 3,
      }),
    );
    const read = await readMatterNumbering(request);
    expect(read.isOk() ? read.value : read.error).toEqual(NUMBERING);
    expect(calls.map(({ route }) => route)).toEqual([
      "GET /v1/workspaces/matter-numbering",
    ]);
  });

  test("shows the first number the convention gives, and flags a number that departs from it", () => {
    expect(matterNumberHint("2026/014", NUMBERING, AT)).toEqual({
      example: "2026/001",
      departs: false,
    });
    // Padding is a minimum: a longer counter still follows the convention.
    expect(matterNumberHint("  2026/1234 ", NUMBERING, AT).departs).toBe(false);
    expect(matterNumberHint("2026/14", NUMBERING, AT).departs).toBe(true);
    expect(matterNumberHint("LEASE-7", NUMBERING, AT).departs).toBe(true);
  });

  test("an empty number departs from nothing", () => {
    expect(matterNumberHint("   ", NUMBERING, AT).departs).toBe(false);
  });
});

test("reselecting a party retains the failed attempt until the form is cancelled", async () => {
  let sequence = 0;
  const createKey = () => String(++sequence);
  const intent = createPutIntent(createKey);
  const { calls, request } = server(() => new Response(null, { status: 503 }));
  const input = {
    ...request,
    intent,
    contactId: "contact-9",
    role: "opposing_party",
  } as const;
  await addMatterParty(input);
  await addMatterParty({ ...input, contactId: "contact-10" });
  await addMatterParty({ ...input, role: "witness" });
  await addMatterParty(input);
  intent.reset();
  await addMatterParty(input);
  await addMatterParty({ ...input, intent: createPutIntent(createKey) });
  expect(calls.map((call) => call.idempotencyKey)).toEqual([
    "1",
    "2",
    "3",
    "1",
    "4",
    "5",
  ]);
});

describe("matter detail drafts", () => {
  for (const field of ["name", "reference"] as const) {
    const sibling = field === "name" ? "reference" : "name";
    test(`a refused ${field} survives saving and refreshing the other field until retry`, async () => {
      const first = { text: "Revised", issue: null };
      const second = { text: "Accepted", issue: null };
      let stored = { ...MATTER };
      let writes = 0;
      const { request } = server(({ body }) => {
        if (body === undefined) {
          return Response.json(stored);
        }
        writes++;
        if (writes === 1) {
          expect(body).toEqual({ [field]: first.text });
          return Response.json({ message: "Refused" }, { status: 409 });
        }
        if (writes === 2) {
          expect(body).toEqual({ [sibling]: second.text });
          stored = { ...stored, [sibling]: second.text };
        } else {
          expect(body).toEqual({ [field]: first.text });
          stored = { ...stored, [field]: first.text };
        }
        return Response.json({});
      });
      const refused = await updateMatter({
        ...request,
        change: { type: field, value: first.text },
      });
      expect(refused.isErr()).toBe(true);
      const drafts = settleMatterField(
        { name: null, reference: null, [field]: first },
        {
          field,
          submitted: first,
          saved: refused,
        },
      );
      const saved = await updateMatter({
        ...request,
        change: { type: sibling, value: second.text },
      });
      const refreshed = settleMatterField(
        { ...drafts, [sibling]: second },
        { field: sibling, submitted: second, saved },
      );
      const detail = (await readMatter(request)).unwrap();
      expect(detail[field]).toBe(MATTER[field]);
      expect(detail[sibling]).toBe(second.text);
      expect(matterFieldValues(refreshed, detail)[field]).toBe(first.text);
      expect(refreshed[field]?.issue).toMatchObject({ detail: "Refused" });
      expect(refreshed[sibling]).toBeNull();
      const retryDraft = refreshed[field];
      ok(retryDraft);
      const retry = await updateMatter({
        ...request,
        change: { type: field, value: retryDraft.text },
      });
      const clean = settleMatterField(refreshed, {
        field,
        submitted: retryDraft,
        saved: retry,
      });
      expect(clean).toEqual({ name: null, reference: null });
      expect((await readMatter(request)).unwrap()[field]).toBe(first.text);
    });

    test(`a late ${field} acknowledgement keeps a newer edit, including a return to the original value`, async () => {
      const reply = Promise.withResolvers<Response>();
      const { request } = server(async () => await reply.promise);
      const submitted = { text: "First", issue: null };
      const saving = updateMatter({
        ...request,
        change: { type: field, value: submitted.text },
      });
      const newer = { text: MATTER[field], issue: null };
      const drafts: MatterDrafts = {
        name: null,
        reference: null,
        [field]: newer,
      };
      reply.resolve(Response.json({}));
      const saved = await saving;
      expect(saved.isOk()).toBe(true);
      const settled = settleMatterField(drafts, { field, submitted, saved });
      const loaded = { ...MATTER, [field]: submitted.text };
      expect(matterFieldValues(settled, loaded)[field]).toBe(MATTER[field]);
      expect(settled[field]?.issue).toBe("unsaved");
    });
  }
});
