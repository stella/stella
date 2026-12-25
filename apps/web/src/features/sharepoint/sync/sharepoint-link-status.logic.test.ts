import { describe, expect, test } from "bun:test";

import {
  SHAREPOINT_FILE_LINK_FAILURE,
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_LAST_CHECK,
  SHAREPOINT_SYNC_AVAILABILITY,
} from "@stll/api-contract/sharepoint";

import { SHAREPOINT_CONNECTION_STATE } from "@/features/sharepoint/sharepoint-access.logic";
import messages from "@/i18n/langs/en.json" with { type: "json" };

import {
  SHAREPOINT_CURRENT_VERSION,
  SHAREPOINT_LINK_ACTION,
  SHAREPOINT_LINK_KEEPING,
  sharepointCurrentVersion,
  sharepointLinkSummary,
  sharepointShownCurrentVersion,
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
      ).flatMap((failureCode) =>
        Object.values(SHAREPOINT_LINK_LAST_CHECK).map((lastCheck) => ({
          mode,
          syncUserId,
          status,
          failureCode,
          lastCheck,
        })),
      ),
    ),
  ),
);

const cases = links.flatMap((link) =>
  Object.values(SHAREPOINT_CONNECTION_STATE).flatMap((connection) =>
    Object.values(SHAREPOINT_SYNC_AVAILABILITY).flatMap((sync) =>
      Object.values(SHAREPOINT_CURRENT_VERSION).flatMap((currentVersion) =>
        [false, true].flatMap((conflictPending) =>
          [false, true].map((canSend) => ({
            link,
            viewerUserId: VIEWER,
            connection,
            sync,
            currentVersion,
            conflictPending,
            canSend,
          })),
        ),
      ),
    ),
  ),
);

// Every call below reads a link whose file holds the current version.
const sentAsideFromThat = {
  currentVersion: SHAREPOINT_CURRENT_VERSION.sent,
  conflictPending: false,
  canSend: false,
} as const;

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

  test("never says in sync after a check that missed", () => {
    for (const args of cases) {
      const { keeping, status } = sharepointLinkSummary(args);
      if (args.link.lastCheck === SHAREPOINT_LINK_LAST_CHECK.missed) {
        expect(status?.key).not.toBe("sharepoint.link.status.inSync");
      } else {
        expect(status?.key).not.toBe("sharepoint.link.status.checkMissed");
      }
      if (keeping.type === SHAREPOINT_LINK_KEEPING.snapshot) {
        expect(status).toBeNull();
      }
    }
  });

  test("says the current version is missing from SharePoint only where it would otherwise say in sync", () => {
    for (const args of cases) {
      const { status } = sharepointLinkSummary(args);
      const asIfSent = sharepointLinkSummary({
        ...args,
        currentVersion: SHAREPOINT_CURRENT_VERSION.sent,
      }).status;
      const missing =
        args.currentVersion === SHAREPOINT_CURRENT_VERSION.notSent &&
        !args.conflictPending &&
        (asIfSent?.key === "sharepoint.link.status.inSync" ||
          asIfSent?.key === "sharepoint.link.status.checkMissed");

      expect(status?.key === "sharepoint.link.status.notInSharepoint").toBe(
        missing,
      );
      if (!missing) {
        expect(status).toEqual(asIfSent);
      }
    }
  });

  test("offers to send the current version beside that status, to who may send it", () => {
    for (const args of cases) {
      const { status, actions } = sharepointLinkSummary(args);

      expect(actions.includes(SHAREPOINT_LINK_ACTION.sendCurrentVersion)).toBe(
        args.canSend &&
          status?.key === "sharepoint.link.status.notInSharepoint",
      );
    }
  });
});

describe("where the current version stands", () => {
  test("SharePoint holds it when the link names it, whatever runs", () => {
    for (const saveUnderway of [false, true]) {
      expect(
        sharepointCurrentVersion({
          syncedVersionId: "v2",
          currentVersionId: "v2",
          saveUnderway,
        }),
      ).toBe(SHAREPOINT_CURRENT_VERSION.sent);
    }
  });

  test("a document without a version has nothing to send", () => {
    expect(
      sharepointCurrentVersion({
        syncedVersionId: null,
        currentVersionId: null,
        saveUnderway: false,
      }),
    ).toBe(SHAREPOINT_CURRENT_VERSION.sent);
  });

  test("another version is not sent yet while this tab saves or pushes it", () => {
    for (const syncedVersionId of ["v1", null]) {
      expect(
        sharepointCurrentVersion({
          syncedVersionId,
          currentVersionId: "v2",
          saveUnderway: true,
        }),
      ).toBe(SHAREPOINT_CURRENT_VERSION.sending);
      expect(
        sharepointCurrentVersion({
          syncedVersionId,
          currentVersionId: "v2",
          saveUnderway: false,
        }),
      ).toBe(SHAREPOINT_CURRENT_VERSION.notSent);
    }
  });
});

describe("a synced link", () => {
  const synced = {
    mode: SHAREPOINT_FILE_LINK_MODE.synced,
    syncUserId: VIEWER,
    status: SHAREPOINT_FILE_LINK_STATUS.inSync,
    failureCode: null,
    lastCheck: SHAREPOINT_LINK_LAST_CHECK.read,
  };

  test("kept by the viewer pauses while their own Microsoft sign-in has lapsed", () => {
    expect(
      sharepointLinkSummary({
        link: synced,
        viewerUserId: VIEWER,
        connection: SHAREPOINT_CONNECTION_STATE.reconnectRequired,
        sync: SHAREPOINT_SYNC_AVAILABILITY.available,
        ...sentAsideFromThat,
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
        ...sentAsideFromThat,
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
        ...sentAsideFromThat,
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
        ...sentAsideFromThat,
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

describe("what the page says about the current version", () => {
  const values = Object.values(SHAREPOINT_CURRENT_VERSION);

  test("agreement shows at once, and a new gap waits for the reads", () => {
    for (const verdict of values) {
      for (const beforeReads of values) {
        for (const reading of [false, true]) {
          const shown = sharepointShownCurrentVersion({
            verdict,
            beforeReads,
            reading,
          });
          const missing =
            verdict === SHAREPOINT_CURRENT_VERSION.notSent &&
            (!reading || beforeReads === SHAREPOINT_CURRENT_VERSION.notSent);

          expect(shown === SHAREPOINT_CURRENT_VERSION.notSent).toBe(missing);
          if (verdict !== SHAREPOINT_CURRENT_VERSION.notSent) {
            expect(shown).toBe(verdict);
          }
        }
      }
    }
  });
});
