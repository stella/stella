import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:https";

import {
  DESKTOP_FEATURE_ACCESS_PATH,
  DESKTOP_FEATURE_IDS,
} from "@stll/api-contract/desktop-feature-access";
import { DESKTOP_ACCOUNT_POLICY } from "@stll/api-contract/desktop-registry";

/** The server an administrator's policy names in this check: this computer.
 *  It plays the browser page that approves the app and the few API answers
 *  setup asks for, so signing in never leaves the machine. */
export const ACCOUNT_ORIGIN = "https://localhost:8443";

const IDENTITY = {
  organizationId: "org_4mK8vQ2pXz",
  userId: "usr_7Rt3nWc9Ld",
} as const;
export const ORGANIZATION_NAME = "Horáková & Vrba";
export const ACCOUNT_NAME = "Tereza Horáková";
const KEY_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

const account = () => ({
  email: "tereza.horakova@horakova-vrba.invalid",
  name: ACCOUNT_NAME,
  verifiedAt: new Date().toISOString(),
});

/** Gives the app back what it opened the browser with, the way the real
 *  page does once the member approves. */
const APPROVAL_PAGE = `<!doctype html>
<meta charset="utf-8">
<title>stella</title>
<p>Connecting stella desktop</p>
<script>
  const asked = new URLSearchParams(location.hash.split("?")[1]);
  const answer = new URLSearchParams({
    correlationId: asked.get("correlationId"),
    userId: ${JSON.stringify(IDENTITY.userId)},
    organizationId: ${JSON.stringify(IDENTITY.organizationId)},
  });
  location.href = "stella://account/complete?" + answer;
</script>`;

type Answer = { body: string; status: number; type: string };

const json = (value: unknown): Answer => ({
  body: JSON.stringify(value),
  status: 200,
  type: "application/json",
});

const answer = ({ method, url }: IncomingMessage): Answer => {
  const { pathname } = new URL(url ?? "/", ACCOUNT_ORIGIN);
  switch (`${method} ${pathname}`) {
    case "GET /settings/account/connections":
      return { body: APPROVAL_PAGE, status: 200, type: "text/html" };
    case "POST /v1/desktop-registry/redeem-link":
      return json({
        account: account(),
        expiresAt: new Date(Date.now() + KEY_LIFETIME_MS).toISOString(),
        key: `${DESKTOP_ACCOUNT_POLICY.keyPrefix}${"4f".repeat(32)}`,
        organizationName: ORGANIZATION_NAME,
        status: "credential",
      });
    case "POST /v1/desktop-registry/request":
      return json({
        account: account(),
        accountImage: null,
        defaultRegistryId: null,
        identity: IDENTITY,
        organizationName: ORGANIZATION_NAME,
        registries: [],
      });
    case `GET ${DESKTOP_FEATURE_ACCESS_PATH}`:
      return json({
        aiUse: { status: "permitted" },
        features: Object.fromEntries(
          DESKTOP_FEATURE_IDS.map((id) => [id, { status: "enabled" }]),
        ),
      });
    default:
      return { body: "", status: 404, type: "text/plain" };
  }
};

type ServerCertificate = { certificate: string; key: string };

export const startAccountServer = async ({
  certificate,
  key,
}: ServerCertificate) => {
  /** Every request, for the evidence: what setup asks a server for. */
  const asked: string[] = [];
  const server = createServer(
    { cert: certificate, key },
    (request, response) => {
      const { body, status, type } = answer(request);
      asked.push(`${status} ${request.method} ${request.url?.split("?")[0]}`);
      request.resume();
      response.writeHead(status, { "content-type": type }).end(body);
    },
  );
  server.listen(Number(new URL(ACCOUNT_ORIGIN).port), "localhost");
  await once(server, "listening");
  return {
    asked,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
};
