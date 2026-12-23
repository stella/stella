import { panic } from "better-result";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { Temporal } from "@stll/time";

export type LocalMicrosoftFile = {
  id: string;
  name: string;
  versionTag: string;
  cTag: string;
  bytes: Buffer;
  lastModifiedDateTime: string;
};

export type LocalMicrosoftServerOptions = {
  port?: number;
  initialFile: LocalMicrosoftFile;
};

const readRequestBody = async (req: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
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
 * Local HTTP server speaking the Microsoft OAuth v2.0 and Microsoft Graph v1.0
 * endpoints that stella's SharePoint integration calls.
 */
export const startLocalMicrosoftServer = async ({
  port = 0,
  initialFile,
}: LocalMicrosoftServerOptions) => {
  let file: LocalMicrosoftFile = { ...initialFile };
  let tokenVersion = 1;
  let activeAccessToken = "ms-access-token-v1";
  let tokenExpired = false;
  let rejectRefresh = false;
  let committedPushes = 0;

  const driveId = "drive-legal-1";
  const siteId = "site-legal-1";

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const origin = `http://127.0.0.1:${String(boundPort)}`;
    const url = new URL(req.url ?? "/", origin);
    const { pathname } = url;

    // OAuth authorize endpoint: immediately issue an authorization code to redirect_uri.
    if (
      req.method === "GET" &&
      /^\/[^/]+\/oauth2\/v2\.0\/authorize$/u.test(pathname)
    ) {
      const redirectUri = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state");
      if (!redirectUri || !state) {
        sendJson(res, 400, { error: "invalid_request" });
        return;
      }
      const target = new URL(redirectUri);
      target.searchParams.set("code", "ms-auth-code-1");
      target.searchParams.set("state", state);
      res.writeHead(302, { location: target.toString() });
      res.end();
      return;
    }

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
      tokenVersion += 1;
      activeAccessToken = `ms-access-token-v${String(tokenVersion)}`;
      sendJson(res, 200, {
        token_type: "Bearer",
        scope:
          "offline_access User.Read Sites.Read.All Files.Read.All Files.ReadWrite.All",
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
      webUrl: `${origin}/sites/legal/${encodeURIComponent(file.name)}`,
      file: {
        mimeType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      },
      parentReference: {
        driveId,
        id: "root",
        path: `/drives/${driveId}/root:`,
      },
      "@microsoft.graph.downloadUrl": `${origin}/download/${file.id}`,
    });

    if (req.method === "GET" && pathname === "/v1.0/me") {
      sendJson(res, 200, {
        id: "ms-user-1",
        displayName: "Klára Novotná",
        mail: "klara.novotna@kancelar-novotna.example",
        userPrincipalName: "klara.novotna@kancelar-novotna.example",
      });
      return;
    }

    if (req.method === "GET" && pathname === "/v1.0/me/drive") {
      sendJson(res, 200, {
        id: driveId,
        name: "Documents",
        driveType: "documentLibrary",
        webUrl: `${origin}/sites/legal/Shared%20Documents`,
      });
      return;
    }

    if (
      req.method === "GET" &&
      (pathname === "/v1.0/sites/followed" || pathname === "/v1.0/sites")
    ) {
      sendJson(res, 200, {
        value: [
          {
            id: siteId,
            displayName: "Legal Matters",
            name: "legal-matters",
            webUrl: `${origin}/sites/legal`,
          },
        ],
      });
      return;
    }

    if (req.method === "GET" && pathname === `/v1.0/sites/${siteId}/drives`) {
      sendJson(res, 200, {
        value: [
          {
            id: driveId,
            name: "Documents",
            driveType: "documentLibrary",
            webUrl: `${origin}/sites/legal/Shared%20Documents`,
          },
        ],
      });
      return;
    }

    if (
      req.method === "GET" &&
      (pathname === `/v1.0/drives/${driveId}/root/children` ||
        pathname === `/v1.0/drives/${driveId}/items/root/children`)
    ) {
      sendJson(res, 200, { value: [itemPayload()] });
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
      (pathname === `/v1.0/drives/${driveId}/items/${file.id}/content` ||
        pathname === `/download/${file.id}`)
    ) {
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
        uploadUrl: `${origin}/upload/${file.id}`,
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

    sendJson(res, 404, {
      error: { code: "itemNotFound", message: `Unhandled path ${pathname}` },
    });
  };

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((error: unknown) => {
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

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  const boundPort =
    typeof address === "object" && address !== null
      ? address.port
      : panic("Local Microsoft server did not bind a port");

  return {
    origin: `http://127.0.0.1:${String(boundPort)}`,
    driveId,
    siteId,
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
