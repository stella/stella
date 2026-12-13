import { panic } from "better-result";

import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import type { SharepointSyncAvailability } from "@stll/api-contract/sharepoint";
import type { SharepointAccessPolicy } from "@stll/api-contract/sharepoint-access";

import type { SharepointConnection } from "./sharepoint-queries";

/**
 * Whether SharePoint exists for the signed-in member, read from the answer of
 * `GET /v1/sharepoint/connection`. Both gates fail closed: the deployment flag
 * answers 404 so the feature is not advertised, and an organization that has
 * not opted in answers 403.
 */
export const SHAREPOINT_ACCESS = {
  /** The deployment does not offer SharePoint; nothing of it is shown. */
  unavailable: "unavailable",
  /** The organization has not turned SharePoint on. */
  disabled: "disabled",
  /** The organization allows it; the member may or may not have connected. */
  enabled: "enabled",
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

const FILE_WRITE_CAPABILITY =
  "files.readwrite" satisfies Microsoft365Capability;

/**
 * What a member asks Microsoft for: reading files, or also saving them. A
 * reconnect keeps what the member granted before.
 */
export const SHAREPOINT_FILE_GRANT = {
  read: ["files.read"],
  write: ["files.read", FILE_WRITE_CAPABILITY],
} as const satisfies Record<string, readonly Microsoft365Capability[]>;

export type SharepointFileGrant =
  (typeof SHAREPOINT_FILE_GRANT)[keyof typeof SHAREPOINT_FILE_GRANT];

/** Whether the organization lets its members save files to SharePoint. */
export const sharepointWriteAllowed = (
  enabledCapabilities: readonly Microsoft365Capability[],
) => enabledCapabilities.includes(FILE_WRITE_CAPABILITY);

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
