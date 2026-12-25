import { panic } from "better-result";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as v from "valibot";

import { pushEach } from "@stll/collections";
import { Temporal } from "@stll/time";

export type LocalMicrosoftFile = {
  id: string;
  name: string;
  versionTag: string;
  cTag: string;
  bytes: Buffer;
  lastModifiedDateTime: string;
};

/** Where the API of the test stack sends its requests to Microsoft. */
const PORT = 4010;
/** The one file host the test stack sends here as well. */
const FILE_ORIGIN = "https://local-microsoft.sharepoint.com";
export const SITE_NAME = "Legal Matters";
export const LIBRARY_NAME = "Documents";
const HOSTS = {
  signIn: "login.microsoftonline.com",
  graph: "graph.microsoft.com",
  files: new URL(FILE_ORIGIN).host,
} as const;

/** Where the test stack's API names the hosts it refused to ask. */
const REFUSED_PATH = "/refused";
const refusedHostsSchema = v.object({ hosts: v.array(v.string()) });

const hostOf = (pathname: string) => {
  if (pathname.startsWith("/v1.0/")) {
    return HOSTS.graph;
  }
  return pathname.includes("/oauth2/") ? HOSTS.signIn : HOSTS.files;
};

const readRequestBody = async (req: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    // No encoding is set on the request, so it yields bytes.
    const bytes: unknown = chunk;
    chunks.push(
      bytes instanceof Buffer
        ? bytes
        : panic("The request body was not read as bytes"),
    );
  }
  return Buffer.concat(chunks);
};

const sendJson = (
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
) => {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
  });
  res.end(payload);
};

/**
 * Answers the Microsoft sign-in, Graph and file host requests of the API's
 * SharePoint connection, each only for the host it belongs to.
 */
export const startLocalMicrosoftServer = async (
  initialFile: LocalMicrosoftFile,
) => {
  let file: LocalMicrosoftFile = { ...initialFile };
  let tokenVersion = 1;
  let activeAccessToken = "ms-access-token-v1";
  let tokenExpired = false;
  let rejectRefresh = false;
  let accessDenied = false;
  let committedPushes = 0;
  const refusedHosts: string[] = [];
  /** Requests this stand-in has no answer for; a journey expects none. */
  const unanswered: string[] = [];
  const answered: string[] = [];

  const driveId = "drive-legal-1";
  // A site id as Graph writes it: the host, the site collection, the site.
  const siteId = `${HOSTS.files},019086ce-4321-7000-8000-0000000000a1,019086ce-4321-7000-8000-0000000000a2`;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const { pathname } = new URL(req.url ?? "/", FILE_ORIGIN);
    if (req.method === "POST" && pathname === REFUSED_PATH) {
      const body: unknown = JSON.parse(
        (await readRequestBody(req)).toString("utf-8"),
      );
      pushEach(refusedHosts, v.parse(refusedHostsSchema, body).hosts);
      sendJson(res, 200, {});
      return;
    }
    const asked = `${req.method ?? ""} ${pathname}`;
    if (req.headers["x-forwarded-host"] !== hostOf(pathname)) {
      unanswered.push(`${asked} for another host`);
      sendJson(res, 421, { error: `Wrong host for ${pathname}` });
      return;
    }
    answered.push(asked);

    // OAuth token endpoint: authorization_code and refresh_token grants.
    if (
      req.method === "POST" &&
      /^\/[^/]+\/oauth2\/v2\.0\/token$/u.test(pathname)
    ) {
      const raw = (await readRequestBody(req)).toString("utf-8");
      const form = new URLSearchParams(raw);
      const grantType = form.get("grant_type");
      if (grantType === "refresh_token" && rejectRefresh) {
        sendJson(res, 400, {
          error: "invalid_grant",
          error_description: "Refresh token has expired or been revoked.",
        });
        return;
      }
      tokenExpired = false;
      // A fresh consent also gives a refresh token that works again.
      rejectRefresh = false;
      tokenVersion += 1;
      activeAccessToken = `ms-access-token-v${String(tokenVersion)}`;
      sendJson(res, 200, {
        token_type: "Bearer",
        // The person agreed to exactly what was asked.
        scope: form.get("scope") ?? "",
        expires_in: 3600,
        access_token: activeAccessToken,
        refresh_token: "ms-refresh-token-1",
      });
      return;
    }

    // All Graph v1.0 calls require a valid Bearer token.
    if (pathname.startsWith("/v1.0/")) {
      const auth = req.headers.authorization;
      if (tokenExpired || auth !== `Bearer ${activeAccessToken}`) {
        sendJson(res, 401, {
          error: {
            code: "InvalidAuthenticationToken",
            message: "Access token has expired.",
          },
        });
        return;
      }
    }

    const itemPayload = () => ({
      id: file.id,
      name: file.name,
      size: file.bytes.length,
      eTag: file.versionTag,
      cTag: file.cTag,
      lastModifiedDateTime: file.lastModifiedDateTime,
      webUrl: `${FILE_ORIGIN}/sites/legal/${encodeURIComponent(file.name)}`,
      file: {
        mimeType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      },
      parentReference: {
        driveId,
        id: "root",
        path: `/drives/${driveId}/root:`,
      },
      "@microsoft.graph.downloadUrl": `${FILE_ORIGIN}/download/${file.id}`,
    });

    if (req.method === "GET" && pathname === "/v1.0/me") {
      sendJson(res, 200, {
        id: "ms-user-1",
        displayName: "Robin Vale",
        mail: "robin.vale@example.test",
        userPrincipalName: "robin.vale@example.test",
      });
      return;
    }

    if (req.method === "GET" && pathname === "/v1.0/me/followedSites") {
      sendJson(res, 200, {
        value: [
          {
            id: siteId,
            displayName: SITE_NAME,
            name: "legal-matters",
            webUrl: `${FILE_ORIGIN}/sites/legal`,
          },
        ],
      });
      return;
    }

    if (
      req.method === "GET" &&
      (pathname === "/v1.0/me/drives" ||
        pathname === `/v1.0/sites/${encodeURIComponent(siteId)}/drives`)
    ) {
      sendJson(res, 200, {
        value: [
          {
            id: driveId,
            name: LIBRARY_NAME,
            driveType: "documentLibrary",
            webUrl: `${FILE_ORIGIN}/sites/legal/Shared%20Documents`,
          },
        ],
      });
      return;
    }

    if (
      req.method === "GET" &&
      pathname === `/v1.0/drives/${driveId}/root/children`
    ) {
      sendJson(res, 200, { value: [itemPayload()] });
      return;
    }

    if (
      accessDenied &&
      pathname.startsWith(`/v1.0/drives/${driveId}/items/${file.id}`)
    ) {
      sendJson(res, 403, {
        error: { code: "accessDenied", message: "Access denied" },
      });
      return;
    }

    if (
      req.method === "GET" &&
      pathname === `/v1.0/drives/${driveId}/items/${file.id}`
    ) {
      if (req.headers["if-none-match"] === file.versionTag) {
        res.writeHead(304);
        res.end();
        return;
      }
      sendJson(res, 200, itemPayload());
      return;
    }

    if (
      req.method === "GET" &&
      pathname === `/v1.0/drives/${driveId}/items/${file.id}/content`
    ) {
      res.writeHead(302, { location: `${FILE_ORIGIN}/download/${file.id}` });
      res.end();
      return;
    }

    if (req.method === "GET" && pathname === `/download/${file.id}`) {
      res.writeHead(200, {
        "content-type":
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "content-length": String(file.bytes.length),
        etag: file.versionTag,
      });
      res.end(file.bytes);
      return;
    }

    if (
      req.method === "POST" &&
      pathname ===
        `/v1.0/drives/${driveId}/items/${file.id}/createUploadSession`
    ) {
      const ifMatch = req.headers["if-match"];
      if (ifMatch !== undefined && ifMatch !== file.versionTag) {
        sendJson(res, 412, {
          error: {
            code: "resourceModified",
            message: "The resource has changed since the caller last read it.",
          },
        });
        return;
      }
      sendJson(res, 200, {
        uploadUrl: `${FILE_ORIGIN}/upload/${file.id}`,
        expirationDateTime: Temporal.Now.instant()
          .add({ minutes: 10 })
          .toString(),
      });
      return;
    }

    if (req.method === "PUT" && pathname === `/upload/${file.id}`) {
      const body = await readRequestBody(req);
      file = {
        ...file,
        bytes: body,
        versionTag: `"etag-pushed-${String(committedPushes + 1)}"`,
        cTag: `"ctag-pushed-${String(committedPushes + 1)}"`,
        lastModifiedDateTime: Temporal.Now.instant().toString(),
      };
      committedPushes += 1;
      sendJson(res, 200, itemPayload());
      return;
    }

    unanswered.push(asked);
    sendJson(res, 501, {
      error: { code: "notImplemented", message: `Unhandled path ${pathname}` },
    });
  };

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((error: unknown) => {
      unanswered.push(`${req.method ?? ""} ${req.url ?? ""} failed`);
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: {
            code: "generalException",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, "127.0.0.1", resolve);
  });

  return {
    updateRemoteFile: (
      next: Pick<LocalMicrosoftFile, "bytes" | "versionTag" | "cTag">,
    ) => {
      file = {
        ...file,
        ...next,
        lastModifiedDateTime: Temporal.Now.instant().toString(),
      };
    },
    expireToken: ({ rejectRefreshToken = true } = {}) => {
      tokenExpired = true;
      rejectRefresh = rejectRefreshToken;
    },
    /** The member's account no longer opens the file; the sign-in still works. */
    denyFile: () => {
      accessDenied = true;
    },
    allowFile: () => {
      accessDenied = false;
    },
    /** Hosts the API asked for that are neither Microsoft nor this computer. */
    refusedHosts: () => [...refusedHosts],
    unanswered: () => [...unanswered],
    /** Every request answered so far. */
    answered: () => [...answered],
    currentFile: () => file,
    committedPushes: () => committedPushes,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
};
