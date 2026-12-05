import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";

import {
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGET,
  CHAT_THREAD_SHARING,
  type ChatThreadAccess,
} from "@stll/api-contract/chat-thread-shares";

import {
  isPrivateThread,
  refusedMatterNames,
  shareAccessRows,
  shareCandidates,
  THREAD_SHARE_ENTRY,
  threadShareEntry,
} from "@/features/chat/thread-shares/thread-share-dialog.logic";
import { APIError } from "@/lib/errors/api";
import { queryView } from "@/lib/query-view.logic";

const OWNER = {
  userId: "user-owner",
  user: {
    email: "klara.dvorakova@dvorak-advokati.cz",
    image: null,
    name: "Klára Dvořáková",
  },
};
const ASSOCIATE = {
  userId: "user-associate",
  user: {
    email: "tomas.benes@dvorak-advokati.cz",
    image: "https://cdn.stll.test/avatars/tomas-benes.png",
    name: "Tomáš Beneš",
  },
};
const PARALEGAL = {
  userId: "user-paralegal",
  user: {
    email: "eva.kratochvilova@dvorak-advokati.cz",
    image: null,
    name: "Eva Kratochvílová",
  },
};

type OrganizationMember = {
  userId: string;
  user: { email: string; image: string | null; name: string };
};
type Organization = { members: OrganizationMember[] } | null;
type Role = "view" | "cowork";
type Shares = {
  participants: { userId: string; name: string; email: string; role: Role }[];
  matterShare: { workspaceId: string; role: Role } | null;
};

const NO_SHARES: Shares = { participants: [], matterShare: null };
const SHARED_WITH_ASSOCIATE: Shares = {
  participants: [
    {
      userId: ASSOCIATE.userId,
      name: ASSOCIATE.user.name,
      email: ASSOCIATE.user.email,
      role: "view",
    },
  ],
  matterShare: null,
};

// Views come from a real query cache, so each state is one TanStack reaches.
const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
let reads = 0;
const nextKey = () => {
  reads += 1;
  return ["read", String(reads)];
};
const viewOf = <T>(queryKey: string[]) =>
  queryView(
    new QueryObserver<T>(client, {
      queryKey,
      enabled: false,
    }).getCurrentResult(),
  );
const loaded = <T>(value: T) => {
  const queryKey = nextKey();
  client.setQueryData(queryKey, value);
  return viewOf<T>(queryKey);
};
const loading = <T>() => viewOf<T>(nextKey());
const failed = async <T>() => {
  const queryKey = nextKey();
  await client
    .query({
      queryKey,
      queryFn: async (): Promise<T> => {
        throw new Error("Read unavailable");
      },
    })
    // swallow-ok: the failed read is the state this view is built from
    .catch(() => undefined);
  return viewOf<T>(queryKey);
};

describe("share candidates", () => {
  test("offers every colleague but the owner and marks who already has access", () => {
    const candidates = shareCandidates({
      organization: loaded<Organization>({
        members: [OWNER, ASSOCIATE, PARALEGAL],
      }),
      shares: loaded(SHARED_WITH_ASSOCIATE),
      ownerUserId: OWNER.userId,
    });
    if (candidates.type !== "items") {
      throw new Error(`Expected candidates, got ${candidates.type}`);
    }
    expect(candidates.members.map(({ userId }) => userId)).toEqual([
      ASSOCIATE.userId,
      PARALEGAL.userId,
    ]);
    expect([...candidates.sharedUserIds]).toEqual([ASSOCIATE.userId]);
  });

  test("is empty once everyone but the owner has access", () => {
    expect(
      shareCandidates({
        organization: loaded<Organization>({ members: [OWNER, ASSOCIATE] }),
        shares: loaded(SHARED_WITH_ASSOCIATE),
        ownerUserId: OWNER.userId,
      }),
    ).toEqual({ type: "empty" });
  });

  test("waits for both reads and fails when either fails", async () => {
    const organization = loaded<Organization>({ members: [OWNER, ASSOCIATE] });
    expect(
      shareCandidates({
        organization,
        shares: loading<Shares>(),
        ownerUserId: OWNER.userId,
      }).type,
    ).toBe("pending");
    expect(
      shareCandidates({
        organization: loading<Organization>(),
        shares: await failed<Shares>(),
        ownerUserId: OWNER.userId,
      }).type,
    ).toBe("error");
  });
});

describe("first share", () => {
  test("a thread with no named or matter share is private", () => {
    expect(isPrivateThread(NO_SHARES)).toBe(true);
    expect(isPrivateThread(SHARED_WITH_ASSOCIATE)).toBe(false);
    expect(
      isPrivateThread({
        participants: [],
        matterShare: { workspaceId: "matter-1", role: "view" },
      }),
    ).toBe(false);
  });
});

describe("access rows", () => {
  test("lists the matter share first and takes pictures from the member list", () => {
    const rows = shareAccessRows(
      {
        participants: [
          ...SHARED_WITH_ASSOCIATE.participants,
          {
            userId: PARALEGAL.userId,
            name: PARALEGAL.user.name,
            email: PARALEGAL.user.email,
            role: "cowork",
          },
        ],
        matterShare: { workspaceId: "matter-1", role: "view" },
      },
      [OWNER, ASSOCIATE, PARALEGAL],
    );
    expect(rows).toEqual([
      { type: "matter", workspaceId: "matter-1", role: "view" },
      {
        type: "member",
        userId: ASSOCIATE.userId,
        name: ASSOCIATE.user.name,
        email: ASSOCIATE.user.email,
        image: ASSOCIATE.user.image,
        role: "view",
      },
      {
        type: "member",
        userId: PARALEGAL.userId,
        name: PARALEGAL.user.name,
        email: PARALEGAL.user.email,
        image: null,
        role: "cowork",
      },
    ]);
  });
});

describe("header share entry", () => {
  test("only the owner of a saved thread can share it, and sees whether it is shared", () => {
    const privateThread: ChatThreadAccess = {
      type: CHAT_THREAD_ACCESS_TYPE.owner,
      sharing: CHAT_THREAD_SHARING.private,
    };
    const sharedThread: ChatThreadAccess = {
      type: CHAT_THREAD_ACCESS_TYPE.owner,
      sharing: CHAT_THREAD_SHARING.shared,
    };
    const reader: ChatThreadAccess = {
      type: CHAT_THREAD_ACCESS_TYPE.participant,
      role: "view",
      owner: {
        type: "member",
        id: OWNER.userId,
        name: OWNER.user.name,
        image: null,
      },
      via: CHAT_THREAD_SHARE_TARGET.member,
    };
    expect(threadShareEntry(privateThread, true)).toBe(
      THREAD_SHARE_ENTRY.share,
    );
    expect(threadShareEntry(sharedThread, true)).toBe(
      THREAD_SHARE_ENTRY.shared,
    );
    expect(threadShareEntry(sharedThread, false)).toBe(THREAD_SHARE_ENTRY.none);
    expect(threadShareEntry(reader, true)).toBe(THREAD_SHARE_ENTRY.none);
  });
});

describe("refused matters", () => {
  const lacksAccess = (details: Record<string, unknown> | undefined) =>
    new APIError({
      code: CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeLacksMatterAccess,
      details,
      message: "Refused",
      status: 400,
    });

  test("names the matters a refused colleague cannot open", () => {
    expect(
      refusedMatterNames(
        lacksAccess({
          matters: [
            { id: "matter-1", name: "Nájem kanceláří Vinohrady" },
            { id: "matter-2", name: "Spor o kupní cenu Hradec" },
          ],
        }),
      ),
    ).toEqual(["Nájem kanceláří Vinohrady", "Spor o kupní cenu Hradec"]);
  });

  test("names nothing for another refusal or a refusal without matters", () => {
    expect(refusedMatterNames(lacksAccess(undefined))).toBeNull();
    expect(refusedMatterNames(lacksAccess({ matters: [] }))).toBeNull();
    expect(
      refusedMatterNames(
        new APIError({
          code: CHAT_THREAD_SHARE_REFUSAL_CODE.limitReached,
          details: { matters: [{ id: "matter-1", name: "Nájem" }] },
          message: "Refused",
          status: 409,
        }),
      ),
    ).toBeNull();
    expect(refusedMatterNames(new Error("Network down"))).toBeNull();
  });
});
