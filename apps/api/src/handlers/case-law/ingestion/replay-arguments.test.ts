import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  DEFAULT_LEASE_WAIT_MINUTES,
  DEFAULT_LIMIT,
  parseReplayArguments,
  REPLAY_USAGE,
} from "@/api/handlers/case-law/ingestion/replay-arguments";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

const FIRST = brandPersistedCaseLawDecisionId(
  "00000000-0000-4000-8000-0000000000a1",
);
const SECOND = brandPersistedCaseLawDecisionId(
  "00000000-0000-4000-8000-0000000000b2",
);

const parse = (...argv: readonly string[]) => parseReplayArguments(argv);

const parsed = (...argv: readonly string[]) => {
  const result = parse(...argv);
  if (Result.isError(result)) {
    throw new TypeError(`Expected valid arguments: ${result.error.message}`);
  }
  return result.value;
};

const rejection = (...argv: readonly string[]): string => {
  const result = parse(...argv);
  if (!Result.isError(result)) {
    throw new TypeError("Expected the arguments to be refused");
  }
  return result.error.message;
};

describe("how many decisions a replay run may visit", () => {
  test("caps the run by default, so an unflagged run cannot run away", () => {
    expect(parsed("--adapter", "eu-ecj").bound).toEqual({
      type: "at-most",
      limit: DEFAULT_LIMIT,
    });
  });

  test("--limit sets the cap", () => {
    expect(parsed("--adapter", "eu-ecj", "--limit", "20").bound).toEqual({
      type: "at-most",
      limit: 20,
    });
  });

  test("--all lifts the cap", () => {
    expect(parsed("--adapter", "eu-ecj", "--all").bound).toEqual({
      type: "all",
    });
  });

  test("--all with --limit is refused rather than resolved", () => {
    expect(rejection("--adapter", "eu-ecj", "--all", "--limit", "20")).toBe(
      "--all and --limit are mutually exclusive visit bounds",
    );
  });

  test.each([["0"], ["-5"], ["many"], ["0.5"], ["1e3"], ["20rows"]])(
    "--limit %p is not a count of decisions",
    (limit) => {
      expect(rejection("--adapter", "eu-ecj", "--limit", limit)).toBe(
        `--limit must be a positive integer, got: ${limit}`,
      );
    },
  );
});

describe("how long a writing run waits for the source's lease", () => {
  test("waits by default, so an unattended run does not lose to an ingestion", () => {
    expect(parsed("--adapter", "eu-ecj").leaseWaitMinutes).toBe(
      DEFAULT_LEASE_WAIT_MINUTES,
    );
  });

  test("zero is a bound, not a missing value: one attempt and no wait", () => {
    expect(
      parsed("--adapter", "eu-ecj", "--lease-wait", "0").leaseWaitMinutes,
    ).toBe(0);
  });

  test.each([["-1"], ["soon"], ["0.5"], ["30minutes"]])(
    "--lease-wait %p is not a wait",
    (minutes) => {
      expect(rejection("--adapter", "eu-ecj", "--lease-wait", minutes)).toBe(
        `--lease-wait must be a non-negative integer, got: ${minutes}`,
      );
    },
  );
});

describe("the rest of a replay's command line", () => {
  test("a run writes nothing and replays the whole source unless told otherwise", () => {
    expect(parsed("--adapter", "eu-ecj")).toMatchObject({
      adapterKey: "eu-ecj",
      after: null,
      apply: false,
      citationLossPolicy: "hold",
      rejectionPolicy: "report",
      resultsOut: null,
      scope: { type: "source" },
    });
  });

  test("the writing flags are read as given", () => {
    expect(
      parsed(
        "--adapter",
        "eu-ecj",
        "--apply",
        "--withdraw-rejected",
        "--accept-lost-citations",
      ),
    ).toMatchObject({
      apply: true,
      citationLossPolicy: "accept",
      rejectionPolicy: "withdraw-no-document",
    });
  });

  test("a dry run has no loss to accept", () => {
    expect(rejection("--adapter", "eu-ecj", "--accept-lost-citations")).toBe(
      "--accept-lost-citations needs --apply: a dry run writes nothing to accept",
    );
  });

  test("a court or a celex narrows the scope", () => {
    expect(
      parsed("--adapter", "cz-nss", "--court", "Nejvyšší soud").scope,
    ).toEqual({ type: "court", court: "Nejvyšší soud" });
    expect(
      parsed("--adapter", "eu-ecj", "--celex", "62022CJ0123").scope,
    ).toEqual({ type: "celex", celex: "62022CJ0123" });
  });

  test("two scopes at once are refused rather than ranked", () => {
    expect(
      rejection(
        "--adapter",
        "eu-ecj",
        "--celex",
        "62022CJ0123",
        "--court",
        "X",
      ),
    ).toBe(
      "--celex, --court, --parser-version and --decision are mutually exclusive replay scopes",
    );
    expect(
      rejection("--adapter", "sk-us", "--parser-version", "12", "--court", "X"),
    ).toBe(
      "--celex, --court, --parser-version and --decision are mutually exclusive replay scopes",
    );
    expect(
      rejection("--adapter", "cz-uohs", "--decision", FIRST, "--court", "X"),
    ).toBe(
      "--celex, --court, --parser-version and --decision are mutually exclusive replay scopes",
    );
  });

  test("named decisions narrow the scope to exactly those ids", () => {
    expect(parsed("--adapter", "cz-uohs", "--decision", FIRST).scope).toEqual({
      type: "decisions",
      decisionIds: [FIRST],
    });
    expect(
      parsed(
        "--adapter",
        "cz-uohs",
        "--decision",
        `${FIRST}, ${SECOND.toUpperCase()}`,
      ).scope,
    ).toEqual({ type: "decisions", decisionIds: [FIRST, SECOND] });
  });

  test.each([
    ["not-a-uuid", "--decision takes decision ids (UUIDs), comma-separated"],
    [`${FIRST},`, "--decision takes decision ids (UUIDs), comma-separated"],
    [`${FIRST},${FIRST}`, "--decision names a decision more than once"],
  ])("--decision %s is refused", (value, message) => {
    expect(rejection("--adapter", "cz-uohs", "--decision", value)).toBe(
      message,
    );
  });

  test("--decision given twice is refused rather than one read", () => {
    expect(
      rejection(
        "--adapter",
        "cz-uohs",
        "--decision",
        FIRST,
        "--decision",
        SECOND,
      ),
    ).toBe("--decision was given more than once");
  });

  test("a parser version narrows the scope to the decisions it wrote", () => {
    expect(
      parsed("--adapter", "sk-us", "--parser-version", "12").scope,
    ).toEqual({ type: "parser-version", parserVersion: 12 });
    expect(
      parsed("--adapter", "sk-us", "--parser-version", "32767").scope,
    ).toEqual({ type: "parser-version", parserVersion: 32_767 });
    // The column is a smallint: a larger version names no stored row.
    for (const value of ["0", "12a", "-1", "1.5", "32768"]) {
      expect(rejection("--adapter", "sk-us", "--parser-version", value)).toBe(
        `--parser-version must be an integer from 1 to 32767, got: ${value}`,
      );
    }
  });

  test("a flag whose value is the next flag has no value", () => {
    expect(rejection("--adapter", "eu-ecj", "--court", "--apply")).toBe(
      "--court requires a value",
    );
  });

  test("no adapter is a usage error", () => {
    expect(rejection("--limit", "20")).toBe(REPLAY_USAGE);
  });

  // Reading the first occurrence and stopping would let the second one
  // through unread: the run would use a bound the operator did not write,
  // and an invalid repeat would never be reported at all.
  test.each([
    [["--adapter", "eu-ecj", "--limit", "20", "--limit", "20rows"], "--limit"],
    [["--adapter", "eu-ecj", "--adapter", "cz-nss"], "--adapter"],
    [["--adapter", "eu-ecj", "--court", "A", "--court", "B"], "--court"],
    [
      ["--adapter", "eu-ecj", "--results-out", "a", "--results-out", "b"],
      "--results-out",
    ],
  ])("a value flag given twice is refused (%p)", (argv, flag) => {
    expect(rejection(...argv)).toBe(`${flag} was given more than once`);
  });
});

describe("where every row's result is written", () => {
  test("--results-out names the file", () => {
    expect(
      parsed("--adapter", "sk-courts", "--results-out", "/tmp/run.jsonl")
        .resultsOut,
    ).toBe("/tmp/run.jsonl");
  });

  test.each([
    [
      ["--adapter", "sk-courts", "--results-out"],
      "--results-out requires a value",
    ],
    [
      ["--adapter", "sk-courts", "--results-out", "--all"],
      "--results-out requires a value",
    ],
    [
      ["--adapter", "sk-courts", "--results-out", ""],
      "--results-out requires a non-empty value",
    ],
  ])("a missing path is refused, not defaulted (%p)", (argv, message) => {
    expect(rejection(...argv)).toBe(message);
  });
});
