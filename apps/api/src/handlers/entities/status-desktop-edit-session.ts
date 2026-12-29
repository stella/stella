import * as v from "valibot";

import { status } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  authorizeDesktopEditSession,
  DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
  DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
  missingDesktopEditSessionBody,
} from "@/api/lib/desktop-edit-sessions";

export const statusDesktopEditSessionParamsSchema = v.object({
  sessionId: resourceIdSchema("desktopEditSession"),
});

const SESSION_TOKEN_LENGTH = 64;
const BEARER_PREFIX = "Bearer ";
const SESSION_TOKEN_PATTERN = /^[a-f0-9]{64}$/u;

export const statusDesktopEditSessionHeadersSchema = v.object({
  authorization: v.optional(v.pipe(v.string(), v.maxLength(4096))),
});

type StatusDesktopEditSessionHandlerProps = {
  headers: { authorization?: string | undefined };
  sessionId: SafeId<"desktopEditSession">;
};

export const statusDesktopEditSessionHandler = async ({
  headers: { authorization },
  sessionId,
}: StatusDesktopEditSessionHandlerProps) => {
  const sessionToken = getSessionToken(authorization);
  if (!sessionToken) {
    return status(401, {
      code: "desktop_edit_session_token_missing",
      message: "Desktop edit session token missing or malformed.",
    });
  }

  const authorizedSession = await authorizeDesktopEditSession({
    sessionId,
    sessionToken,
  });

  if (authorizedSession.status === "missing") {
    return status(404, missingDesktopEditSessionBody(authorizedSession));
  }

  if (authorizedSession.status === "token-mismatch") {
    return status(409, {
      code: DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
      message: DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
    });
  }

  if (authorizedSession.status === "token-expired") {
    return status(401, {
      code: "desktop_edit_session_token_expired",
      message:
        "Desktop edit session token has expired. Reopen the document from stella.",
    });
  }

  if (authorizedSession.status === "permission-revoked") {
    return status(403, {
      code: "desktop_edit_session_permission_revoked",
      message:
        "Desktop edit permission was revoked. Reopen the document from stella.",
    });
  }

  return { status: "open" };
};

/**
 * The desktop edit-session token travels in the Authorization header only:
 * a query string lands in access logs, proxy caches, and referrers.
 */
const getSessionToken = (authorization: string | undefined): string | null => {
  if (!authorization) {
    return null;
  }
  if (
    !authorization.startsWith(BEARER_PREFIX) ||
    authorization.length !== BEARER_PREFIX.length + SESSION_TOKEN_LENGTH
  ) {
    return null;
  }
  const bearerToken = authorization.slice(BEARER_PREFIX.length);
  return SESSION_TOKEN_PATTERN.test(bearerToken) ? bearerToken : null;
};
