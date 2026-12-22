import path from "node:path";
/**
 * Capture a parser fixture from its source, with provenance.
 *
 * Fetches a URL and writes the response bytes verbatim, next to a
 * `<name>.provenance.json` sidecar naming their sha256, the URL and the
 * capture time. `src/tests/fixture-provenance.test.ts` recomputes that
 * hash on every run, so a fixture written by hand — or edited after
 * capture — fails the suite.
 *
 * Writes bytes exactly as served: no reformatting, no re-indentation, no
 * trailing-newline fixups. Source whitespace is part of what the parser
 * is being tested against, and supplying whitespace the source did not
 * send is how a parser bug hides behind a green suite.
 *
 * Usage:
 *   bun apps/api/scripts/capture-parser-fixture.ts <url>
 *   bun apps/api/scripts/capture-parser-fixture.ts <url> --name cz-nss-8-as-12-2026.html
 *   bun apps/api/scripts/capture-parser-fixture.ts <url> --dir src/handlers/.../__fixtures__
 *   bun apps/api/scripts/capture-parser-fixture.ts <url> --note "spacer-span verdict"
 *   bun apps/api/scripts/capture-parser-fixture.ts <url> --name page.html.gz --gzip
 *   bun apps/api/scripts/capture-parser-fixture.ts <url> --body query.json
 *
 * `--body` posts a request body read from a file and records it in the
 * sidecar, because a search API's address alone does not name what was
 * asked for: without the query, a recapture of the same URL is a different
 * document.
 *
 * A URL on a known publisher's host waits for that publisher's shared request
 * slot first.
 *
 * The eu-ecj decision corpus is not captured with this script: those
 * fixtures are paired with their Formex oracle, which only the adapter's
 * own query path can resolve. Re-record them with
 * `bun apps/api/scripts/record-eu-ecj-fixtures.ts`, which writes the
 * same sidecars. A single page in that directory that has no oracle to
 * pair with is captured here, with `--gzip` for the directory's
 * convention.
 */

import { reservePublisherGateSlot } from "@stll/case-law-adapters/publisher-policy";
import { publisherGateForUrl } from "@stll/case-law-ingestion-core/publisher-gates";
import { isPathInside } from "@stll/portable-path";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import { INGESTION_USER_AGENT } from "@/api/lib/case-law/ingestion-user-agent";
import { registerSharedPublisherGate } from "@/api/lib/rate-limit/publisher-request-gate";

import {
  CAPTURED_FIXTURE_ROOTS,
  formatProvenance,
  provenancePathOf,
} from "../src/tests/fixture-provenance";

const API_ROOT = path.resolve(import.meta.dir, "..");
const DEFAULT_DIR = CAPTURED_FIXTURE_ROOTS[0];
const FETCH_TIMEOUT_MS = 120_000;

const log = (message: string): void => {
  process.stdout.write(`${message}\n`);
};

// The declaration-level annotation is what lets TypeScript narrow after a
// call: an inferred never on the initializer alone does not.
const fail: (message: string) => never = (message) => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};

/** Value of `--flag <value>`, or undefined when the flag is absent. */
const flagValue = (
  argv: readonly string[],
  flag: string,
): string | undefined => {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
};

/**
 * Whether `child` really sits under `parent`.
 *
 * Compared through `path.relative` rather than a string prefix, which
 * would also accept a sibling directory whose name merely starts with
 * the root's (`__fixtures__-backup`).
 */
const isInside = (child: string, parent: string): boolean =>
  isPathInside(path.resolve(API_ROOT, parent), path.resolve(API_ROOT, child));

/** Filename implied by a URL, for when `--name` is not given. */
const nameFromUrl = (url: URL): string | undefined => {
  const base = path.basename(url.pathname);
  return base.length > 0 && base !== "/" ? base : undefined;
};

type CaptureParserFixtureOptions = {
  argv: readonly string[];
  apiRoot?: string;
  fetchPage?: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;
};

export const captureParserFixture = async ({
  argv,
  apiRoot = API_ROOT,
  fetchPage = fetch,
}: CaptureParserFixtureOptions): Promise<void> => {
  const rawUrl = argv.find((argument) => !argument.startsWith("--"));
  if (rawUrl === undefined) {
    fail(
      "usage: bun apps/api/scripts/capture-parser-fixture.ts <url> [--name <file>] [--dir <path>] [--note <text>]",
    );
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    fail(`not a URL: ${rawUrl}`);
  }

  const name = flagValue(argv, "--name") ?? nameFromUrl(url);
  if (name === undefined) {
    fail(`cannot derive a filename from ${rawUrl}; pass --name`);
  }

  const dir = flagValue(argv, "--dir") ?? DEFAULT_DIR;
  const relativePath = path.join(dir, name);
  // A capture outside a declared root is never hash-checked, so the
  // guard would pass while the fixture drifts. Refuse rather than write
  // a fixture nothing watches.
  if (!CAPTURED_FIXTURE_ROOTS.some((root) => isInside(relativePath, root))) {
    fail(
      `${relativePath} is outside the captured-fixture roots, where the provenance test would never see it.\n` +
        `Add the directory to CAPTURED_FIXTURE_ROOTS in src/tests/fixture-provenance.ts first.`,
    );
  }

  const bodyPath = flagValue(argv, "--body");
  const body =
    bodyPath === undefined ? undefined : await Bun.file(bodyPath).text();

  // A plain request, not the publisher client: the fixture is the bytes served.
  const gateId = publisherGateForUrl(url);
  if (gateId !== undefined) {
    await reservePublisherGateSlot(gateId);
  }
  const response = await fetchPage(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      "User-Agent": INGESTION_USER_AGENT,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { method: "POST", body }),
  });
  if (!response.ok) {
    fail(`${url.href}: ${response.status} ${response.statusText}`);
  }
  // A 204 is `ok`, and this API answers one for a query it will not serve.
  // Writing those zero bytes as the fixture would record the refusal as the
  // document.
  if (response.status === 204) {
    fail(`${url.href}: 204, the source served no body for this request`);
  }

  const served = new Uint8Array(await response.arrayBuffer());
  // Compression is not a rewrite: gunzipping gives the served bytes back
  // exactly, and the sidecar pins what is on disk, which is what the
  // guard rehashes. Directories whose fixtures run to hundreds of
  // kilobytes store them this way.
  const bytes = argv.includes("--gzip") ? Bun.gzipSync(served) : served;
  const flagNote = flagValue(argv, "--note");
  const note =
    body === undefined
      ? flagNote
      : [`POST body: ${body.trim()}`, flagNote].filter(Boolean).join("; ");
  await Bun.write(path.resolve(apiRoot, relativePath), bytes);
  await Bun.write(
    path.resolve(apiRoot, provenancePathOf(relativePath)),
    formatProvenance({
      capture: "recorded",
      sha256: hashSha256Hex(bytes),
      sourceUrl: url.href,
      capturedAt: new Date().toISOString(),
      ...(note === undefined ? {} : { note }),
    }),
  );

  log(`${relativePath}: ${bytes.length} bytes`);
  log(`${provenancePathOf(relativePath)}: recorded`);
};

if (import.meta.main) {
  registerSharedPublisherGate();
  await captureParserFixture({ argv: process.argv.slice(2) });
}
