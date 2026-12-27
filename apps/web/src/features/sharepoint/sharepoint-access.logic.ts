import { panic } from "better-result";

import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import {
  SHAREPOINT_ORGANIZATION_ACCESS,
  SHAREPOINT_SYNC_AVAILABILITY,
  type SharepointSyncAvailability,
} from "@stll/api-contract/sharepoint";
import type { SharepointAccessPolicy } from "@stll/api-contract/sharepoint-access";

import type { QueryView } from "@/lib/query-view.logic";

import type { SharepointConnection } from "./sharepoint-queries";

/**
 * Whether SharePoint exists for the signed-in member, read from the answer of
 * `GET /v1/sharepoint/connection`. Both gates fail closed: the deployment flag
 * answers 404 so the feature is not advertised, and an organization that has
 * not opted in answers 403 or names that state in its answer.
 */
export const SHAREPOINT_ACCESS = {
  /** The deployment does not offer SharePoint; nothing of it is shown. */
  unavailable: "unavailable",
  /** The organization has not turned SharePoint on. */
  disabled: SHAREPOINT_ORGANIZATION_ACCESS.disabled,
  /** The organization allows it; the member may or may not have connected. */
  enabled: SHAREPOINT_ORGANIZATION_ACCESS.enabled,
} as const;

export type SharepointAccess =
  | { type: typeof SHAREPOINT_ACCESS.unavailable }
  | { type: typeof SHAREPOINT_ACCESS.disabled }
  | {
      type: typeof SHAREPOINT_ACCESS.enabled;
      connection: SharepointConnection | null;
      /** What the organization lets its members grant. */
      enabledCapabilities: readonly Microsoft365Capability[];
      /** Whether this deployment keeps linked files up to date. */
      sync: SharepointSyncAvailability;
      /** Whether bringing a file in asks who will be able to read it. */
      accessPolicy: SharepointAccessPolicy;
    };

/**
 * Whether a list shows SharePoint. Only a confirmed answer takes it away: a
 * read that failed, also over an older "not offered", leaves the row to say so.
 */
export const sharepointOffer = (
  view: QueryView<SharepointAccess, Error>,
): "unknown" | "offered" | "notOffered" => {
  switch (view.type) {
    case "pending":
    case "empty":
      return "unknown";
    case "error":
      return "offered";
    case "items":
      return view.items.type === SHAREPOINT_ACCESS.unavailable &&
        view.refetchError === undefined
        ? "notOffered"
        : "offered";
    default:
      view satisfies never;
      return panic("Unknown SharePoint gate view");
  }
};

const FEATURE_ABSENT_STATUS = 404;
const ORGANIZATION_DISABLED_STATUS = 403;

/**
 * The gate a refused connection read stands for, or `null` when the refusal
 * is a real failure (an outage, a transport error) the caller must surface.
 */
export const sharepointAccessFromRefusal = ({
  status,
  transport,
}: {
  status: number;
  /** Set when the request never got an HTTP answer. */
  transport: boolean;
}):
  | { type: typeof SHAREPOINT_ACCESS.unavailable }
  | { type: typeof SHAREPOINT_ACCESS.disabled }
  | null => {
  if (transport) {
    return null;
  }
  switch (status) {
    case FEATURE_ABSENT_STATUS:
      return { type: SHAREPOINT_ACCESS.unavailable };
    case ORGANIZATION_DISABLED_STATUS:
      return { type: SHAREPOINT_ACCESS.disabled };
    default:
      return null;
  }
};

/** What the member's own connection lets them do. */
export const SHAREPOINT_CONNECTION_STATE = {
  notConnected: "not-connected",
  connected: "connected",
  reconnectRequired: "reconnect-required",
} as const;

export type SharepointConnectionState =
  (typeof SHAREPOINT_CONNECTION_STATE)[keyof typeof SHAREPOINT_CONNECTION_STATE];

export const sharepointConnectionState = (
  connection: Pick<SharepointConnection, "status"> | null,
): SharepointConnectionState => {
  if (connection === null) {
    return SHAREPOINT_CONNECTION_STATE.notConnected;
  }
  switch (connection.status) {
    case "connected":
      return SHAREPOINT_CONNECTION_STATE.connected;
    case "reconnect_required":
      return SHAREPOINT_CONNECTION_STATE.reconnectRequired;
    default:
      connection.status satisfies never;
      return panic(
        `Unknown SharePoint connection status: ${String(connection.status)}`,
      );
  }
};

type SharepointEnabledAccess = Extract<
  SharepointAccess,
  { type: typeof SHAREPOINT_ACCESS.enabled }
>;

const FILE_READ_CAPABILITY = "files.read" satisfies Microsoft365Capability;

const FILE_WRITE_CAPABILITY =
  "files.readwrite" satisfies Microsoft365Capability;

/**
 * What a member asks Microsoft for: reading files, or also saving them. A
 * reconnect keeps what the member granted before.
 */
export const SHAREPOINT_FILE_GRANT = {
  read: [FILE_READ_CAPABILITY],
  write: [FILE_READ_CAPABILITY, FILE_WRITE_CAPABILITY],
} as const satisfies Record<string, readonly Microsoft365Capability[]>;

export type SharepointFileGrant =
  (typeof SHAREPOINT_FILE_GRANT)[keyof typeof SHAREPOINT_FILE_GRANT];

/** Whether the organization lets its members save files to SharePoint. */
export const sharepointWriteAllowed = (
  enabledCapabilities: readonly Microsoft365Capability[],
) => enabledCapabilities.includes(FILE_WRITE_CAPABILITY);

/**
 * Whether the organization offers its members saving files: it allows it, and
 * the deployment keeps linked files up to date, which saving writes back to.
 */
const sharepointWriteOffered = ({
  sync,
  enabledCapabilities,
}: Pick<SharepointEnabledAccess, "sync" | "enabledCapabilities">) =>
  sync === SHAREPOINT_SYNC_AVAILABILITY.available &&
  sharepointWriteAllowed(enabledCapabilities);

/**
 * The organization's capabilities with saving files turned on or off; the
 * others, calendar reading included, stay as they are. Reading files always
 * stays on: an empty set turns SharePoint off and removes every connection.
 */
export const sharepointCapabilitiesWithFileWrite = ({
  enabledCapabilities,
  fileWrite,
}: {
  enabledCapabilities: readonly Microsoft365Capability[];
  fileWrite: boolean;
}): readonly [Microsoft365Capability, ...Microsoft365Capability[]] => {
  const others = enabledCapabilities.filter(
    (capability) =>
      capability !== FILE_READ_CAPABILITY &&
      capability !== FILE_WRITE_CAPABILITY,
  );
  return fileWrite
    ? [FILE_READ_CAPABILITY, ...others, FILE_WRITE_CAPABILITY]
    : [FILE_READ_CAPABILITY, ...others];
};

/**
 * What to store once an administrator turned SharePoint on, read from the
 * gate after the switch: saving files comes on with it where the deployment
 * keeps linked files up to date. `null` when there is nothing to change.
 * Only turning SharePoint on asks this, so an organization that already has
 * it on keeps what it chose.
 */
export const sharepointCapabilitiesOnTurningOn = (access: SharepointAccess) => {
  switch (access.type) {
    case SHAREPOINT_ACCESS.unavailable:
    case SHAREPOINT_ACCESS.disabled:
      return null;
    case SHAREPOINT_ACCESS.enabled:
      return access.sync === SHAREPOINT_SYNC_AVAILABILITY.available &&
        !sharepointWriteAllowed(access.enabledCapabilities)
        ? sharepointCapabilitiesWithFileWrite({
            enabledCapabilities: access.enabledCapabilities,
            fileWrite: true,
          })
        : null;
    default:
      access satisfies never;
      return panic("Unknown SharePoint gate");
  }
};

/** Whether the member's own Microsoft grant writes files, or what is missing. */
export const SHAREPOINT_WRITE_ACCESS = {
  granted: "granted",
  /** Connected without the file write grant. */
  notGranted: "not-granted",
  notConnected: SHAREPOINT_CONNECTION_STATE.notConnected,
  reconnectRequired: SHAREPOINT_CONNECTION_STATE.reconnectRequired,
} as const;

export type SharepointWriteAccess =
  (typeof SHAREPOINT_WRITE_ACCESS)[keyof typeof SHAREPOINT_WRITE_ACCESS];

export const sharepointWriteAccess = (
  connection: {
    status: SharepointConnection["status"];
    capabilities: readonly Microsoft365Capability[];
  } | null,
): SharepointWriteAccess => {
  const state = sharepointConnectionState(connection);
  switch (state) {
    case SHAREPOINT_CONNECTION_STATE.notConnected:
      return SHAREPOINT_WRITE_ACCESS.notConnected;
    case SHAREPOINT_CONNECTION_STATE.reconnectRequired:
      return SHAREPOINT_WRITE_ACCESS.reconnectRequired;
    case SHAREPOINT_CONNECTION_STATE.connected:
      return connection?.capabilities.includes(FILE_WRITE_CAPABILITY) === true
        ? SHAREPOINT_WRITE_ACCESS.granted
        : SHAREPOINT_WRITE_ACCESS.notGranted;
    default:
      state satisfies never;
      return panic("Unknown SharePoint connection state");
  }
};

/**
 * Whether a member is connected without the grant to save files that their
 * organization offers: their edits to synced files are not saved back until
 * they give it. A member whose organization does not offer saving is never
 * asked.
 */
export const sharepointWriteGrantMissing = (
  access: Pick<SharepointEnabledAccess, "sync" | "enabledCapabilities"> & {
    connection: Parameters<typeof sharepointWriteAccess>[0];
  },
) =>
  sharepointWriteOffered(access) &&
  sharepointWriteAccess(access.connection) ===
    SHAREPOINT_WRITE_ACCESS.notGranted;
