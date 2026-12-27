import type { APIRequestContext } from "@playwright/test";
import { createHmac } from "node:crypto";

import { sha256Hex } from "@stll/sha256/node";
import { Temporal } from "@stll/time";

import { API_REQUEST_TIMEOUT_MS } from "./api";

// The object store docker-compose.yml starts for local stacks.
const LOCAL_STORE = {
  accessKeyId: "stella-rustfs-dev",
  secretAccessKey: "stella-rustfs-dev-secret",
  region: "us-east-1",
  bucket: "http://localhost:9000/stella",
} as const;
const SIGNATURE_SECONDS = "60";

const hmac = (key: string | Buffer, data: string) =>
  createHmac("sha256", key).update(data).digest();

/** A read signed with the store's own key, so no API decides the answer. */
const signedRead = (object: URL) => {
  const time = Temporal.Now.instant()
    .toString({ smallestUnit: "second" })
    .replaceAll(/[-:]/gu, "");
  const day = time.slice(0, 8);
  const scope = `${day}/${LOCAL_STORE.region}/s3/aws4_request`;
  const url = new URL(object.pathname, object.origin);
  // Signature V4 wants these in this order.
  for (const [name, value] of [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${LOCAL_STORE.accessKeyId}/${scope}`],
    ["X-Amz-Date", time],
    ["X-Amz-Expires", SIGNATURE_SECONDS],
    ["X-Amz-SignedHeaders", "host"],
  ] as const) {
    url.searchParams.append(name, value);
  }
  const canonical = [
    "GET",
    url.pathname,
    url.searchParams.toString(),
    `host:${url.host}`,
    "",
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", time, scope, sha256Hex(canonical)].join(
    "\n",
  );
  const dayKey = hmac(`AWS4${LOCAL_STORE.secretAccessKey}`, day);
  const serviceKey = hmac(hmac(dayKey, LOCAL_STORE.region), "s3");
  const key = hmac(serviceKey, "aws4_request");
  url.searchParams.append("X-Amz-Signature", hmac(key, toSign).toString("hex"));
  return url.toString();
};

/** What the object store itself answers for one object: 200, or 404. */
export const storedObjectStatus = async (
  request: APIRequestContext,
  key: string,
) => {
  const object = new URL(`${LOCAL_STORE.bucket}/${key}`);
  const response = await request.get(signedRead(object), {
    timeout: API_REQUEST_TIMEOUT_MS,
  });
  const status = response.status();
  await response.dispose();
  return status;
};
