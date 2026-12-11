import { describe, expect, test } from "bun:test";

import {
  SHAREPOINT_FILE_LINK_FAILURE,
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_SYNC_AVAILABILITY,
} from "@stll/api-contract/sharepoint";

import { SHAREPOINT_CONNECTION_STATE } from "@/features/sharepoint/sharepoint-access.logic";
import messages from "@/i18n/langs/en.json" with { type: "json" };

import {
  SHAREPOINT_LINK_ACTION,
  SHAREPOINT_LINK_KEEPING,
  sharepointLinkSummary,
} from "./sharepoint-link-status.logic";

const VIEWER = "user-viewer";
const MEMBER = "user-member";

const messageAt = (key: string): unknown => {
  let node: unknown = messages;
  for (const part of key.split(".")) {
    node =
      typeof node === "object" && node !== null
        ? Object.entries(node).find(([name]) => name === part)?.[1]
        : undefined;
  }
  return node;
};

// Every link the API can answer: each mode, keeper and status, with the
// failure code only a failed pull carries.
const links = Object.values(SHAREPOINT_FILE_LINK_MODE).flatMap((mode) =>
  (mode === SHAREPOINT_FILE_LINK_MODE.snapshot
    ? [null]
    : [VIEWER, MEMBER, null]
  ).flatMap((syncUserId) =>
    (mode === SHAREPOINT_FILE_LINK_MODE.snapshot
      ? [SHAREPOINT_FILE_LINK_STATUS.inSync]
      : Object.values(SHAREPOINT_FILE_LINK_STATUS)
    ).flatMap((status) =>
      (status === SHAREPOINT_FILE_LINK_STATUS.pullFailed
        ? Object.values(SHAREPOINT_FILE_LINK_FAILURE)
        : [null]
      ).map((failureCode) => ({ mode, syncUserId, status, failureCode })),
    ),
  ),
);

const cases = links.flatMap((link) =>
  Object.values(SHAREPOINT_CONNECTION_STATE).flatMap((connection) =>
    Object.values(SHAREPOINT_SYNC_AVAILABILITY).map((sync) => ({
      link,
      viewerUserId: VIEWER,
      connection,
      sync,
    })),
  ),
);

describe("every SharePoint link the viewer can see", () => {
  test("names what the last check found in a message that exists, except for a snapshot", () => {
    for (const args of cases) {
      const { keeping, status } = sharepointLinkSummary(args);
      if (keeping.type === SHAREPOINT_LINK_KEEPING.snapshot) {
        expect(status).toBeNull();
      } else {
        expect(typeof messageAt(status?.key ?? "")).toBe("string");
      }
    }
  });

  test("offers only what the viewer's connection and the deployment allow", () => {
    for (const args of cases) {
      const { keeping, actions } = sharepointLinkSummary(args);
      const canKeep =
        args.sync === SHAREPOINT_SYNC_AVAILABILITY.available &&
        args.connection === SHAREPOINT_CONNECTION_STATE.connected;

      expect(actions.at(-1)).toBe(SHAREPOINT_LINK_ACTION.unlink);
      expect(new Set(actions).size).toBe(actions.length);
      expect(actions.includes(SHAREPOINT_LINK_ACTION.checkNow)).toBe(
        canKeep && keeping.type === SHAREPOINT_LINK_KEEPING.viewer,
      );
      expect(actions.includes(SHAREPOINT_LINK_ACTION.keepUpToDate)).toBe(
        canKeep && keeping.type === SHAREPOINT_LINK_KEEPING.snapshot,
      );
      expect(actions.includes(SHAREPOINT_LINK_ACTION.takeOver)).toBe(
        canKeep &&
          (keeping.type === SHAREPOINT_LINK_KEEPING.member ||
            keeping.type === SHAREPOINT_LINK_KEEPING.nobody),
      );
      expect(actions.includes(SHAREPOINT_LINK_ACTION.stopKeeping)).toBe(
        keeping.type !== SHAREPOINT_LINK_KEEPING.snapshot,
      );
    }
  });
});

describe("a synced link", () => {
  const synced = {
    mode: SHAREPOINT_FILE_LINK_MODE.synced,
    syncUserId: VIEWER,
    status: SHAREPOINT_FILE_LINK_STATUS.inSync,
    failureCode: null,
  };

  test("kept by the viewer pauses while their own Microsoft sign-in has lapsed", () => {
    expect(
      sharepointLinkSummary({
        link: synced,
        viewerUserId: VIEWER,
        connection: SHAREPOINT_CONNECTION_STATE.reconnectRequired,
        sync: SHAREPOINT_SYNC_AVAILABILITY.available,
      }),
    ).toEqual({
      keeping: { type: SHAREPOINT_LINK_KEEPING.viewer },
      status: { key: "sharepoint.link.status.paused", tone: "warning" },
      actions: [
        SHAREPOINT_LINK_ACTION.reconnect,
        SHAREPOINT_LINK_ACTION.stopKeeping,
        SHAREPOINT_LINK_ACTION.unlink,
      ],
    });
  });

  test("kept by another member names them and can be taken over", () => {
    expect(
      sharepointLinkSummary({
        link: { ...synced, syncUserId: MEMBER },
        viewerUserId: VIEWER,
        connection: SHAREPOINT_CONNECTION_STATE.connected,
        sync: SHAREPOINT_SYNC_AVAILABILITY.available,
      }),
    ).toEqual({
      keeping: { type: SHAREPOINT_LINK_KEEPING.member, userId: MEMBER },
      status: { key: "sharepoint.link.status.inSync", tone: "success" },
      actions: [
        SHAREPOINT_LINK_ACTION.takeOver,
        SHAREPOINT_LINK_ACTION.stopKeeping,
        SHAREPOINT_LINK_ACTION.unlink,
      ],
    });
  });

  test("whose newer file could not be added says why", () => {
    expect(
      sharepointLinkSummary({
        link: {
          ...synced,
          status: SHAREPOINT_FILE_LINK_STATUS.pullFailed,
          failureCode: SHAREPOINT_FILE_LINK_FAILURE.fileTooLarge,
        },
        viewerUserId: VIEWER,
        connection: SHAREPOINT_CONNECTION_STATE.connected,
        sync: SHAREPOINT_SYNC_AVAILABILITY.available,
      }).status,
    ).toEqual({
      key: "sharepoint.link.failure.fileTooLarge",
      tone: "destructive",
    });
  });

  test("says checks are off while the deployment does not keep files up to date", () => {
    expect(
      sharepointLinkSummary({
        link: synced,
        viewerUserId: VIEWER,
        connection: SHAREPOINT_CONNECTION_STATE.connected,
        sync: SHAREPOINT_SYNC_AVAILABILITY.unavailable,
      }),
    ).toEqual({
      keeping: { type: SHAREPOINT_LINK_KEEPING.viewer },
      status: {
        key: "errors.apiCodes.sharepointSyncUnavailable",
        tone: "neutral",
      },
      actions: [
        SHAREPOINT_LINK_ACTION.stopKeeping,
        SHAREPOINT_LINK_ACTION.unlink,
      ],
    });
  });
});
