import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  resolveAwsDefaultCredentials,
  resolveAwsRegion,
  signAwsV4Request,
} from "./sigv4";

describe("signAwsV4Request", () => {
  test("matches the official AWS SigV4 IAM GetUser test vector", () => {
    const headers = signAwsV4Request({
      method: "GET",
      url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
      region: "us-east-1",
      service: "iam",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      nowMs: Date.parse("2015-08-30T12:36:00Z"),
    });

    expect(headers["x-amz-date"]).toBe("20150830T123600Z");
    expect(headers["authorization"]).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
    );
  });

  test("signs AWS JSON 1.0 POST requests with x-amz-target and session token", () => {
    const headers = signAwsV4Request({
      method: "POST",
      url: "https://monitoring.eu-central-1.amazonaws.com/",
      region: "eu-central-1",
      service: "monitoring",
      credentials: {
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        sessionToken: "FwoGZXIvYXdzEBYaEXAMPLE",
      },
      headers: {
        "Content-Type": "application/x-amz-json-1.0",
        "X-Amz-Target": "GraniteServiceVersion20100801.GetMetricData",
      },
      body: JSON.stringify({
        StartTime: 1_700_000_000,
        EndTime: 1_700_000_600,
      }),
      nowMs: Date.parse("2026-10-01T12:00:00Z"),
    });

    expect(headers["x-amz-date"]).toBe("20261001T120000Z");
    expect(headers["x-amz-security-token"]).toBe("FwoGZXIvYXdzEBYaEXAMPLE");
    expect(headers["authorization"]).toContain(
      "Credential=AKIAIOSFODNN7EXAMPLE/20261001/eu-central-1/monitoring/aws4_request",
    );
    expect(headers["authorization"]).toContain(
      "SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target",
    );
  });

  test("double-encodes Lambda ARN path segments by default for non-S3 services", () => {
    const arn =
      "arn:aws:lambda:eu-central-1:123456789012:function:stella-visual-preview";
    const url = `https://lambda.eu-central-1.amazonaws.com/2015-03-31/functions/${encodeURIComponent(arn)}/invocations`;
    const doubleEncoded = signAwsV4Request({
      method: "POST",
      url,
      region: "eu-central-1",
      service: "lambda",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      headers: {
        "Content-Type": "application/json",
        "X-Amz-Invocation-Type": "RequestResponse",
      },
      body: new TextEncoder().encode('{"document":"<p>hi</p>"}'),
      nowMs: Date.parse("2026-10-01T12:00:00Z"),
    });
    const singleEncoded = signAwsV4Request({
      method: "POST",
      url,
      region: "eu-central-1",
      service: "lambda",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      headers: {
        "Content-Type": "application/json",
        "X-Amz-Invocation-Type": "RequestResponse",
      },
      body: new TextEncoder().encode('{"document":"<p>hi</p>"}'),
      nowMs: Date.parse("2026-10-01T12:00:00Z"),
      doubleEncodePath: false,
    });

    expect(doubleEncoded["authorization"]).not.toBe(
      singleEncoded["authorization"],
    );
  });
});

describe("resolveAwsRegion and resolveAwsDefaultCredentials", () => {
  test("prefers AWS_REGION over AWS_DEFAULT_REGION and fails when absent", () => {
    expect(
      resolveAwsRegion({
        AWS_REGION: "eu-central-1",
        AWS_DEFAULT_REGION: "us-east-1",
      }).unwrapOr(null),
    ).toBe("eu-central-1");
    expect(
      resolveAwsRegion({ AWS_DEFAULT_REGION: "us-west-2" }).unwrapOr(null),
    ).toBe("us-west-2");
    expect(resolveAwsRegion({}).isErr()).toBe(true);
  });

  test("resolves explicit environment credentials without network access", async () => {
    const result = await resolveAwsDefaultCredentials({
      runtimeEnv: {
        AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
        AWS_SECRET_ACCESS_KEY: "SECRETEXAMPLE",
        AWS_SESSION_TOKEN: "TOKENEXAMPLE",
      },
    });
    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value).toEqual({
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "SECRETEXAMPLE",
        sessionToken: "TOKENEXAMPLE",
      });
    }
  });

  // Standalone entrypoints reach request signing without the object-storage
  // module, so signing on its own has to find the role's credentials.
  test("resolves container credentials in a process that loads only request signing", async () => {
    using endpoint = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        Response.json({
          AccessKeyId: "container-access-key",
          SecretAccessKey: "container-secret-key",
          Token: "container-session-token",
        }),
    });
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "--no-env-file",
        "-e",
        `
          const { resolveAwsDefaultCredentials } = await import("./src/lib/aws/sigv4.ts");
          const resolved = await resolveAwsDefaultCredentials();
          console.log(JSON.stringify(resolved.isOk() ? resolved.value : resolved.error.reason));
        `,
      ],
      cwd: fileURLToPath(new URL("../../..", import.meta.url)),
      // No server setting: reading one at import would end the child here.
      env: {
        PATH: process.env["PATH"],
        AWS_CONTAINER_CREDENTIALS_FULL_URI: new URL("/role", endpoint.url).href,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ stdout: stdout.trim(), stderr, exit }).toEqual({
      stdout: JSON.stringify({
        accessKeyId: "container-access-key",
        secretAccessKey: "container-secret-key",
        sessionToken: "container-session-token",
      }),
      stderr: "",
      exit: 0,
    });
  });
});
