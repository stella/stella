import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  MICROSOFT365_CAPABILITIES,
  type Microsoft365Capability,
} from "@stll/api-contract/microsoft365";
import { SHAREPOINT_SYNC_AVAILABILITY } from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";

import {
  SHAREPOINT_ACCESS,
  SHAREPOINT_CONNECTION_STATE,
  SHAREPOINT_WRITE_ACCESS,
  type SharepointAccess,
  sharepointAccessFromRefusal,
  sharepointCapabilitiesOnTurningOn,
  sharepointCapabilitiesWithFileWrite,
  sharepointConnectionState,
  sharepointOffer,
  sharepointWriteAccess,
  sharepointWriteGrantMissing,
} from "./sharepoint-access.logic";

describe("SharePoint gate", () => {
  test("only a confirmed 'not offered' hides it", () => {
    const retry = () => panic("The gate never reads again");
    const failure = new Error("Unavailable");
    const unavailable = { type: SHAREPOINT_ACCESS.unavailable } as const;
    expect(sharepointOffer({ type: "pending" })).toBe("unknown");
    expect(sharepointOffer({ type: "items", items: unavailable, retry })).toBe(
      "notOffered",
    );
    expect(
      sharepointOffer({
        type: "items",
        items: unavailable,
        refetchError: failure,
        retry,
      }),
    ).toBe("offered");
    expect(sharepointOffer({ type: "error", error: failure, retry })).toBe(
      "offered",
    );
  });

  test("a deployment without SharePoint answers 404, which hides it", () => {
    expect(
      sharepointAccessFromRefusal({ status: 404, transport: false }),
    ).toEqual({ type: SHAREPOINT_ACCESS.unavailable });
  });

  test("an organization that has not opted in answers 403", () => {
    expect(
      sharepointAccessFromRefusal({ status: 403, transport: false }),
    ).toEqual({ type: SHAREPOINT_ACCESS.disabled });
  });

  test("an outage or a request that never got an answer is a failure, not a gate", () => {
    for (const status of [400, 409, 429, 500, 502, 503]) {
      expect(
        sharepointAccessFromRefusal({ status, transport: false }),
      ).toBeNull();
    }
    expect(
      sharepointAccessFromRefusal({ status: 404, transport: true }),
    ).toBeNull();
    expect(
      sharepointAccessFromRefusal({ status: 0, transport: true }),
    ).toBeNull();
  });
});

describe("SharePoint connection state", () => {
  test("follows the stored connection", () => {
    expect(sharepointConnectionState(null)).toBe(
      SHAREPOINT_CONNECTION_STATE.notConnected,
    );
    expect(sharepointConnectionState({ status: "connected" })).toBe(
      SHAREPOINT_CONNECTION_STATE.connected,
    );
    expect(sharepointConnectionState({ status: "reconnect_required" })).toBe(
      SHAREPOINT_CONNECTION_STATE.reconnectRequired,
    );
  });
});

describe("SharePoint write access", () => {
  test("writes only with a connection that granted file writes", () => {
    expect(
      sharepointWriteAccess({
        status: "connected",
        capabilities: ["files.read", "files.readwrite"],
      }),
    ).toBe(SHAREPOINT_WRITE_ACCESS.granted);
    expect(
      sharepointWriteAccess({
        status: "connected",
        capabilities: ["files.read"],
      }),
    ).toBe(SHAREPOINT_WRITE_ACCESS.notGranted);
  });

  test("a missing or expired sign-in comes before the grant", () => {
    expect(sharepointWriteAccess(null)).toBe(
      SHAREPOINT_WRITE_ACCESS.notConnected,
    );
    expect(
      sharepointWriteAccess({
        status: "reconnect_required",
        capabilities: ["files.read", "files.readwrite"],
      }),
    ).toBe(SHAREPOINT_WRITE_ACCESS.reconnectRequired);
  });
});

type SharepointEnabledAccess = Extract<
  SharepointAccess,
  { type: typeof SHAREPOINT_ACCESS.enabled }
>;

const ALLOWS_SAVING = [
  "files.read",
  "files.readwrite",
] as const satisfies readonly Microsoft365Capability[];

const enabledAccess = ({
  enabledCapabilities = ALLOWS_SAVING,
  sync = SHAREPOINT_SYNC_AVAILABILITY.available,
}: {
  enabledCapabilities?: readonly Microsoft365Capability[];
  sync?: SharepointEnabledAccess["sync"];
} = {}): SharepointEnabledAccess => ({
  type: SHAREPOINT_ACCESS.enabled,
  connection: null,
  enabledCapabilities,
  sync,
  accessPolicy: SHAREPOINT_ACCESS_POLICY.off,
});

const READS_ONLY = {
  status: "connected",
  capabilities: ["files.read"],
} as const;

/** Every subset of the capabilities, in catalogue order. */
const capabilitySets: Microsoft365Capability[][] = [[]];
for (const capability of MICROSOFT365_CAPABILITIES) {
  for (const set of capabilitySets.slice()) {
    capabilitySets.push([...set, capability]);
  }
}

describe("a member connected without the grant to save files", () => {
  const allowsSaving = {
    enabledCapabilities: ALLOWS_SAVING,
    sync: SHAREPOINT_SYNC_AVAILABILITY.available,
  };

  test("is asked for it only where the organization allows saving and files are kept up to date", () => {
    expect(
      sharepointWriteGrantMissing({ ...allowsSaving, connection: READS_ONLY }),
    ).toBe(true);
    expect(
      sharepointWriteGrantMissing({
        ...allowsSaving,
        enabledCapabilities: ["files.read", "calendar.read"],
        connection: READS_ONLY,
      }),
    ).toBe(false);
    expect(
      sharepointWriteGrantMissing({
        ...allowsSaving,
        sync: SHAREPOINT_SYNC_AVAILABILITY.unavailable,
        connection: READS_ONLY,
      }),
    ).toBe(false);
  });

  test("is not asked once granted, nor before connecting or while the sign-in has lapsed", () => {
    expect(
      sharepointWriteGrantMissing({
        ...allowsSaving,
        connection: { status: "connected", capabilities: ALLOWS_SAVING },
      }),
    ).toBe(false);
    expect(
      sharepointWriteGrantMissing({ ...allowsSaving, connection: null }),
    ).toBe(false);
    expect(
      sharepointWriteGrantMissing({
        ...allowsSaving,
        connection: { ...READS_ONLY, status: "reconnect_required" },
      }),
    ).toBe(false);
  });
});

describe("turning saving files on or off for the organization", () => {
  test("changes only saving, keeps reading files on and never sends an empty set", () => {
    for (const enabledCapabilities of capabilitySets.filter((set) =>
      set.includes("files.read"),
    )) {
      for (const fileWrite of [true, false]) {
        const next = sharepointCapabilitiesWithFileWrite({
          enabledCapabilities,
          fileWrite,
        });
        expect(next.at(0)).toBe("files.read");
        expect(next.includes("files.readwrite")).toBe(fileWrite);
        expect(next.includes("calendar.read")).toBe(
          enabledCapabilities.includes("calendar.read"),
        );
        expect(new Set(next).size).toBe(next.length);
      }
    }
  });
});

describe("turning SharePoint on for the organization", () => {
  test("turns saving on with it exactly where linked files are kept up to date, and changes nothing else", () => {
    for (const enabledCapabilities of capabilitySets.filter((set) =>
      set.includes("files.read"),
    )) {
      for (const sync of Object.values(SHAREPOINT_SYNC_AVAILABILITY)) {
        const next = sharepointCapabilitiesOnTurningOn(
          enabledAccess({ enabledCapabilities, sync }),
        );
        const turnsSavingOn =
          sync === SHAREPOINT_SYNC_AVAILABILITY.available &&
          !enabledCapabilities.includes("files.readwrite");
        expect(next).toEqual(
          turnsSavingOn
            ? sharepointCapabilitiesWithFileWrite({
                enabledCapabilities,
                fileWrite: true,
              })
            : null,
        );
        if (next !== null) {
          expect(new Set(next)).toEqual(
            new Set([...enabledCapabilities, "files.readwrite"]),
          );
        }
      }
    }
  });

  test("stores nothing where the switch did not take SharePoint on", () => {
    expect(
      sharepointCapabilitiesOnTurningOn({ type: SHAREPOINT_ACCESS.disabled }),
    ).toBeNull();
    expect(
      sharepointCapabilitiesOnTurningOn({
        type: SHAREPOINT_ACCESS.unavailable,
      }),
    ).toBeNull();
  });
});
