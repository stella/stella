import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Fetcher } from "@stll/fetch";

import {
  type AwsRuntimeCredentialsOutcome,
  resolveAwsRuntimeCredentials,
} from "./runtime-credentials";

const credentialDocument = {
  AccessKeyId: "role-access-key",
  SecretAccessKey: "role-secret-key",
  Token: "role-session-token",
};
const loaded = {
  type: "loaded",
  credentials: {
    accessKeyId: "role-access-key",
    secretAccessKey: "role-secret-key",
    sessionToken: "role-session-token",
  },
} as const satisfies AwsRuntimeCredentialsOutcome;

const serveCredentials = (
  answer: (request: Request) => Response | Promise<Response>,
) => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer });

const urlOf = (input: string | URL | Request): string =>
  input instanceof Request ? input.url : String(input);

/** Sends for real, and records which endpoints were asked. */
const recordingFetcher = () => {
  const urls: string[] = [];
  const fetcher: Fetcher = async (url, init) => {
    urls.push(urlOf(url));
    return await fetch(url, { ...init, timeout: false });
  };
  return { urls, fetcher };
};

describe("container credentials", () => {
  test("authorizes with the token file's current content", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "stella-role-"));
    const tokenFile = path.join(directory, "token");
    await Bun.write(tokenFile, "file-token\n");
    const authorizations: (string | null)[] = [];
    using endpoint = serveCredentials((request) => {
      authorizations.push(request.headers.get("authorization"));
      return Response.json(credentialDocument);
    });

    const outcome = await resolveAwsRuntimeCredentials({
      runtimeEnv: {
        AWS_CONTAINER_CREDENTIALS_FULL_URI: endpoint.url.href,
        AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: tokenFile,
      },
    });
    await rm(directory, { recursive: true });

    expect(outcome).toEqual(loaded);
    expect(authorizations).toEqual(["file-token"]);
  });

  test("does not fall back to the instance role when the task token is unreadable", async () => {
    // IMDS answers with the EC2 instance's role, which on ECS is the host's
    // and is routinely broader than the task's. A task configured for
    // container credentials whose token file cannot be read must fail, not
    // quietly run under wider credentials than it was granted.
    const { fetcher, urls } = recordingFetcher();

    const outcome = await resolveAwsRuntimeCredentials({
      fetcher,
      runtimeEnv: {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task",
        AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE:
          "/var/run/secrets/does-not-exist",
      },
    });

    expect(outcome).toMatchObject({
      type: "container-unavailable",
      reason: "token-unreadable",
    });
    // Neither the container endpoint, which needs the token, nor IMDS.
    expect(urls).toEqual([]);
  });

  test.each([
    ["empty", ""],
    ["blank", " \n\t\n"],
  ])("takes an %s token file for an unreadable one", async (_name, content) => {
    const directory = await mkdtemp(path.join(tmpdir(), "stella-role-"));
    const tokenFile = path.join(directory, "token");
    await Bun.write(tokenFile, content);
    const { fetcher, urls } = recordingFetcher();

    const outcome = await resolveAwsRuntimeCredentials({
      fetcher,
      runtimeEnv: {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task",
        AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: tokenFile,
      },
    });
    await rm(directory, { recursive: true });

    expect(outcome).toMatchObject({
      type: "container-unavailable",
      reason: "token-unreadable",
    });
    expect(urls).toEqual([]);
  });

  test.each([
    "http://credentials.example/role",
    "http://169.254.170.2.credentials.example/role",
    "http://169.254.170.2@credentials.example/role",
    "http://localhost.credentials.example/role",
    "http://127.0.0.10/role",
    "http://[fd00:ec2::230]/role",
    "ftp://169.254.170.2/role",
    "file:///role",
  ])("asks neither %s nor the instance endpoint", async (url) => {
    const { fetcher, urls } = recordingFetcher();

    const outcome = await resolveAwsRuntimeCredentials({
      fetcher,
      runtimeEnv: { AWS_CONTAINER_CREDENTIALS_FULL_URI: url },
    });

    expect(outcome).toMatchObject({
      type: "container-unavailable",
      reason: "endpoint-failed",
    });
    expect(urls).toEqual([]);
  });

  test.each([
    "https://credentials.example/role",
    "http://169.254.170.23/v1/credentials",
    "http://[fd00:ec2::23]/v1/credentials",
    "http://[::1]:4000/role",
    "http://LOCALHOST:4000/role",
  ])("accepts the endpoint %s", async (url) => {
    const urls: string[] = [];

    const outcome = await resolveAwsRuntimeCredentials({
      fetcher: async (input) => {
        urls.push(urlOf(input));
        return await Promise.resolve(Response.json(credentialDocument));
      },
      runtimeEnv: { AWS_CONTAINER_CREDENTIALS_FULL_URI: url },
    });

    expect(outcome).toEqual(loaded);
    expect(urls).toEqual([new URL(url).href]);
  });

  test("does not follow a redirect", async () => {
    const asked: string[] = [];
    using endpoint = serveCredentials((request) => {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      return pathname === "/elsewhere"
        ? Response.json(credentialDocument)
        : Response.redirect("/elsewhere", 302);
    });

    const outcome = await resolveAwsRuntimeCredentials({
      runtimeEnv: {
        AWS_CONTAINER_CREDENTIALS_FULL_URI: new URL("/role", endpoint.url).href,
      },
    });

    expect(outcome).toMatchObject({
      type: "container-unavailable",
      reason: "endpoint-failed",
    });
    expect(asked).toEqual(["/role"]);
  });

  test.each([
    ["a refusal", () => new Response("denied", { status: 403 })],
    ["a document that is not JSON", () => new Response("role-secret-key")],
    ["an incomplete document", () => Response.json({ AccessKeyId: "a" })],
    [
      "a body over the size limit",
      () =>
        Response.json({ ...credentialDocument, Padding: "x".repeat(65_536) }),
    ],
  ])(
    "reports %s without asking the instance endpoint",
    async (_name, answer) => {
      using endpoint = serveCredentials(answer);
      const { fetcher, urls } = recordingFetcher();

      const outcome = await resolveAwsRuntimeCredentials({
        fetcher,
        runtimeEnv: { AWS_CONTAINER_CREDENTIALS_FULL_URI: endpoint.url.href },
      });

      expect(outcome).toMatchObject({
        type: "container-unavailable",
        reason: "endpoint-failed",
      });
      expect(Bun.inspect(outcome)).not.toContain("role-secret-key");
      expect(urls).toEqual([endpoint.url.href]);
    },
  );

  test("an abort ends the request with the caller's reason", async () => {
    const controller = new AbortController();
    const reason = new DOMException("fixture deadline", "TimeoutError");
    using endpoint = serveCredentials(async (request) => {
      controller.abort(reason);
      await new Promise<void>((resolve) => {
        request.signal.addEventListener("abort", () => resolve(), {
          once: true,
        });
      });
      return Response.json(credentialDocument);
    });
    const { fetcher, urls } = recordingFetcher();

    const resolved = await Result.tryPromise({
      try: async () =>
        await resolveAwsRuntimeCredentials({
          fetcher,
          runtimeEnv: { AWS_CONTAINER_CREDENTIALS_FULL_URI: endpoint.url.href },
          signal: controller.signal,
        }),
      catch: (cause) => cause,
    });

    expect(resolved.isErr() && resolved.error).toBe(reason);
    expect(urls).toEqual([endpoint.url.href]);
  });
});

describe("instance credentials", () => {
  const IMDS = "http://169.254.169.254/latest";

  test("are read with a session token when no container is configured", async () => {
    const requests: { url: string; headers: RequestInit["headers"] }[] = [];
    const answers = new Map([
      [`${IMDS}/api/token`, "imds-token"],
      [`${IMDS}/meta-data/iam/security-credentials/`, "host-role\n"],
      [
        `${IMDS}/meta-data/iam/security-credentials/host-role`,
        JSON.stringify(credentialDocument),
      ],
    ]);

    const outcome = await resolveAwsRuntimeCredentials({
      runtimeEnv: {},
      fetcher: async (input, init) => {
        const url = urlOf(input);
        requests.push({ url, headers: init?.headers });
        return await Promise.resolve(
          new Response(answers.get(url) ?? panic(`Unexpected request: ${url}`)),
        );
      },
    });

    expect(outcome).toEqual(loaded);
    const session = { "X-aws-ec2-metadata-token": "imds-token" };
    expect(requests).toEqual([
      {
        url: `${IMDS}/api/token`,
        headers: { "X-aws-ec2-metadata-token-ttl-seconds": "300" },
      },
      {
        url: `${IMDS}/meta-data/iam/security-credentials/`,
        headers: session,
      },
      {
        url: `${IMDS}/meta-data/iam/security-credentials/host-role`,
        headers: session,
      },
    ]);
  });

  test("are the next source after an invalid relative container URI", async () => {
    const urls: string[] = [];

    const outcome = await resolveAwsRuntimeCredentials({
      runtimeEnv: {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "v2/credentials/task",
      },
      fetcher: async (url) => {
        urls.push(urlOf(url));
        return await Promise.resolve(new Response(null, { status: 404 }));
      },
    });

    expect(outcome).toEqual({ type: "not-found" });
    expect(urls).toEqual([`${IMDS}/api/token`]);
  });
});
