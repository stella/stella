import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools-types";
import { toSafeId } from "@/lib/safe-id";

const LEASE = toSafeId<"entity">("01a14063-8701-7101-8768-774f6e586c00");

const VERSION_2 = {
  entityId: LEASE,
  fieldId: toSafeId<"field">("01a14063-8701-7101-8768-774f6e586c12"),
  versionId: toSafeId<"entityVersion">("01a14063-8701-7101-8768-774f6e586c22"),
  versionNumber: 2,
  shownAs: "current" as const,
};

const VERSION_3 = {
  entityId: LEASE,
  fieldId: toSafeId<"field">("01a14063-8701-7101-8768-774f6e586c13"),
  versionId: toSafeId<"entityVersion">("01a14063-8701-7101-8768-774f6e586c23"),
  versionNumber: 3,
  shownAs: "current" as const,
};

// A chat about a lease that goes on after a new version was saved.
export const CHAT_VERSION_CHANGE_CASSETTE = [
  {
    createdAt: new Date("2026-10-15T16:26:00.000Z"),
    edited: false,
    id: "01a14063-8701-7101-8768-774f6e586c71",
    role: "user",
    revision: 0,
    metadata: { askedOnVersion: VERSION_2 },
    parts: [{ type: "text", content: "Who repairs the roof?" }],
  },
  {
    createdAt: new Date("2026-10-15T16:26:08.000Z"),
    edited: false,
    id: "01a14063-8701-7101-8768-774f6e586c72",
    role: "assistant",
    revision: 0,
    metadata: { turnTiming: { status: "finished", durationMs: 8000 } },
    parts: [
      {
        type: "text",
        content:
          "The tenant repairs the roof. Clause 7.2 puts all repairs on the tenant, and clause 7.3 excepts only damage the landlord caused.",
      },
    ],
  },
  {
    createdAt: new Date("2026-10-16T08:12:07.000Z"),
    edited: false,
    id: "01a14063-8701-7101-8768-774f6e586c73",
    role: "user",
    revision: 0,
    metadata: { askedOnVersion: VERSION_3 },
    parts: [{ type: "text", content: "Is that still so?" }],
  },
  {
    createdAt: new Date("2026-10-16T08:12:15.000Z"),
    edited: false,
    id: "01a14063-8701-7101-8768-774f6e586c74",
    role: "assistant",
    revision: 0,
    metadata: { turnTiming: { status: "finished", durationMs: 8000 } },
    parts: [
      {
        type: "text",
        content:
          "No. Clause 7.2 now puts repairs of the roof and the outer walls on the landlord.",
      },
    ],
  },
] satisfies readonly PersistedChatMessage[];
