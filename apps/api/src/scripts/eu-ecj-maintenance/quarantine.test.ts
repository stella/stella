import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  type StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import {
  euEcjAdapter,
  reparseEcjQuarantine,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import {
  parseTipOptions,
  runEuEcjMaintenance,
} from "@/api/scripts/eu-ecj-maintenance";
import {
  recoverJournal,
  validateQuarantineResume,
} from "@/api/scripts/eu-ecj-maintenance/journal";
import {
  appendJournal,
  createJournal,
  journalOwner,
  MaintenanceJournalError,
  openJournalForRecovery,
  readJournalRecords,
} from "@/api/scripts/eu-ecj-maintenance/journal-file";
import {
  type QuarantinePlan,
  quarantinePlanDigest,
} from "@/api/scripts/eu-ecj-maintenance/quarantine";

import listing from "./__fixtures__/cellar-listing.json";

const binding = listing.results.bindings[0];
const document = new TextDecoder().decode(
  Bun.gunzipSync(
    await Bun.file(
      new URL("__fixtures__/cellar-item.html.gz", import.meta.url),
    ).bytes(),
  ),
);
const raw = new TextEncoder().encode(
  encodeSourceRawEnvelope({ listing: JSON.stringify(binding), document }),
);
const quarantine: StoredRawReparseInput = {
  raw,
  contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  caseNumber: `plaintext-quarantine:${"a".repeat(64)}`,
  sourceDocumentId: "62021CJ0128:en",
  court: "",
  language: "en",
  ecli: null,
  decisionDate: "2024-01-18",
  decisionType: null,
  sourceUrl: null,
  documentUrl: null,
  metadata: {},
};

describe("EU quarantine replay", () => {
  test("requires zero publisher budget and a reviewed plan for apply", () => {
    const args = [
      "quarantine-replay",
      "--celex",
      "62021CJ0128",
      "--max-variants",
      "1",
      "--deadline-seconds",
      "30",
      "--results-out",
      "run.jsonl",
    ];
    expect(parseTipOptions([...args, "--max-requests", "0"])?.command).toEqual({
      mode: "plan",
      celex: "62021CJ0128",
    });
    expect(parseTipOptions([...args, "--max-requests", "2"])).toBeUndefined();
    expect(
      parseTipOptions([...args, "--max-requests", "0", "--apply"]),
    ).toBeUndefined();
    expect(
      parseTipOptions([
        ...args,
        "--max-requests",
        "0",
        "--apply",
        "--plan",
        "plan.json",
      ])?.command,
    ).toEqual({ mode: "apply", celex: "62021CJ0128", path: "plan.json" });
    expect(
      parseTipOptions([...args, "--max-requests", "0", "--override-cooldown"]),
    ).toBeUndefined();
    const resume = ["--resume-journal", "prior.jsonl"];
    expect(
      parseTipOptions([...args, "--max-requests", "0", ...resume]),
    ).toBeUndefined();
    expect(
      parseTipOptions([
        ...args,
        "--max-requests",
        "0",
        "--apply",
        "--plan",
        "plan.json",
        ...resume,
      ])?.command,
    ).toEqual({
      mode: "apply",
      celex: "62021CJ0128",
      path: "plan.json",
      resumeJournal: "prior.jsonl",
    });
  });

  test("recovers the exact publisher identity from the retained listing", () => {
    const recovered = reparseEcjQuarantine(quarantine);
    expect(recovered.type).toBe("parsed");
    if (recovered.type !== "parsed") {
      return;
    }
    expect(recovered.result).toMatchObject({
      sourceDocumentId: quarantine.sourceDocumentId,
      ecli: "ECLI:EU:C:2024:49",
      court: "Court of Justice",
    });
    expect(recovered.result.plainTextOutcome.type).toBe("accepted");
    expect(recovered.result.isListingOnly).not.toBe(true);
  });

  test("rejects a binding from a different variant", () => {
    expect(
      reparseEcjQuarantine({
        ...quarantine,
        sourceDocumentId: "62021CJ0128:fr",
        language: "fr",
      }).type,
    ).toBe("rejected");
    expect(
      reparseEcjQuarantine({ ...quarantine, decisionDate: "2024-01-19" }).type,
    ).toBe("rejected");
  });

  test("replays invalid UTF-8 bytes like the ordinary stored parser", async () => {
    if (binding === undefined) {
      throw new Error("Missing binding in the Cellar listing fixture");
    }
    const ordinary = euEcjAdapter.reparseStoredRaw;
    const original = reparseEcjQuarantine(quarantine);
    if (ordinary === undefined || original.type !== "parsed") {
      throw new Error("Expected the recorded decision to be reparseable");
    }
    const { decisionType } = original.result;
    const marker = "invalid-byte-marker";
    const malformed = Buffer.from(
      encodeSourceRawEnvelope({
        listing: JSON.stringify(binding),
        document: document.replace(
          "made by decision",
          () => `${marker} made by decision`,
        ),
      }),
    );
    const offset = malformed.indexOf(marker);
    expect(offset).toBeGreaterThanOrEqual(0);
    malformed[offset] = 0xff;
    const stored = { ...quarantine, raw: malformed };
    const regular = await ordinary({
      ...stored,
      ecli: binding.ecli.value,
      decisionDate: binding.date.value,
      decisionType: decisionType ?? null,
      metadata: {
        celex: binding.celex.value,
        ecli: binding.ecli.value,
        decisionDate: binding.date.value,
        decisionType,
      },
    });
    if (regular.type !== "parsed") {
      throw new Error(
        "Expected the ordinary stored parser to decode the fixture",
      );
    }
    expect(regular.result.fulltext).toContain("\uFFFDnvalid-byte-marker");
    expect(reparseEcjQuarantine(stored)).toEqual(regular);
  });

  test("recovers only intents for the journal's quarantined decision", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "eu-replay-"));
    const resultsPath = path.join(directory, "apply.jsonl");
    const celex = "62021CJ0128";
    const english = { celex, language: "EN" } as const;
    try {
      const file = await createJournal(resultsPath);
      try {
        const append = appendJournal(file);
        await append({
          type: "quarantine-apply-scope",
          celex,
          owner: journalOwner(),
        });
        await append({
          type: "intent",
          attemptId: Bun.randomUUIDv7(),
          variant: english,
        });
        await append({
          type: "intent",
          attemptId: Bun.randomUUIDv7(),
          variant: { ...english, celex: "62022CJ0128" },
        });
        await append({ type: "journal-stop" });
      } finally {
        await file.close();
      }
      const result = await recoverJournal({
        path: resultsPath,
        maxVariants: 1,
        signal: new AbortController().signal,
        readHeld: async (variants) => {
          expect(variants).toEqual([english]);
          return new Set([`document:${celex}:en`]);
        },
      });
      expect(result).toMatchObject({
        type: "journal-recovered",
        settled: 1,
        heldAtRecovery: 1,
        damage: [{ type: "damaged-record", line: 6 }],
        requests: 0,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("EU quarantine resume journal", () => {
  const celex = "62021CJ0128";
  const plan: QuarantinePlan = {
    celex,
    version: 1,
    maxVariants: 1,
    candidates: [],
    notApplicable: [],
  };
  const scope = { celex, planDigest: quarantinePlanDigest(plan) };
  const withJournals = async (
    check: (files: {
      priorPath: string;
      priorText: string;
      apply: () => Promise<number>;
      resultsPath: string;
    }) => Promise<void>,
    headerKind = "quarantine-apply-scope",
  ) => {
    const directory = await mkdtemp(path.join(tmpdir(), "eu-replay-resume-"));
    const priorPath = path.join(directory, "prior.jsonl");
    const planPath = path.join(directory, "plan.jsonl");
    const resultsPath = path.join(directory, "results.jsonl");
    const write = async (target: string, records: unknown[]) => {
      const file = await createJournal(target);
      try {
        const append = appendJournal(file);
        for (const record of records) {
          await append(record);
        }
      } finally {
        await file.close();
      }
    };
    try {
      await write(planPath, [
        { type: "quarantine-plan-scope", celex },
        { type: "quarantine-planned", plan },
      ]);
      await write(priorPath, [
        {
          type: headerKind,
          ...scope,
          owner: { ...journalOwner(), pid: 2_147_483_647 },
        },
        { type: "quarantine-apply-admitted" },
        { type: "quarantine-candidate" },
        {
          type: "intent",
          variant: { celex, language: "EN" },
          attemptId: Bun.randomUUIDv7(),
        },
        { type: "journal-stop", detail: "café\n/\\\ud800" },
      ]);
      const priorText = await Bun.file(priorPath).text();
      await check({
        priorPath,
        priorText,
        resultsPath,
        apply: async () =>
          await runEuEcjMaintenance(
            [
              "quarantine-replay",
              "--celex",
              celex,
              "--plan",
              planPath,
              "--apply",
              "--resume-journal",
              priorPath,
              "--results-out",
              resultsPath,
              "--max-variants",
              "1",
              "--max-requests",
              "0",
              "--deadline-seconds",
              "30",
            ],
            getPublisherRequestGate(),
          ),
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };

  const tornFixture = (text: string) => {
    const bytes = Buffer.from(text);
    const offset = bytes.lastIndexOf(Buffer.from("\n"), bytes.length - 2) + 1;
    // Stop after the first byte of a multibyte character in the final frame.
    const end = bytes.indexOf(Buffer.from("é"), offset) + 1;
    const segment = bytes.subarray(offset, end);
    return {
      torn: bytes.subarray(0, end),
      evidence: { offset, length: segment.length, sha256: sha256Hex(segment) },
    };
  };

  test.each(["damaged", "unrecognized"] as const)(
    "refuses a %s recovery header with a nonzero exit and no append",
    async (header) => {
      await withJournals(
        async ({ priorPath, priorText }) => {
          if (header === "damaged") {
            await Bun.write(
              priorPath,
              priorText.replace(
                "quarantine-apply-scope",
                "invalid-apply-scope",
              ),
            );
          }
          const beforeRecovery = await Bun.file(priorPath).bytes();
          expect(
            await runEuEcjMaintenance(
              [
                "journal-recover",
                "--journal",
                priorPath,
                "--max-variants",
                "1",
                "--max-requests",
                "0",
                "--deadline-seconds",
                "30",
              ],
              getPublisherRequestGate(),
            ),
          ).toBe(1);
          expect(await Bun.file(priorPath).bytes()).toEqual(beforeRecovery);
        },
        header === "damaged" ? "quarantine-apply-scope" : "unrecognized-scope",
      );
    },
  );

  test.each([
    ["missing file", () => undefined, "resume-journal-unreadable"],
    [
      "mid-file damage",
      (text: string) =>
        text.replace(/[^\n]*quarantine-candidate[^\n]*/u, '{"payload":"torn'),
      "resume-journal-damaged",
    ],
    [
      "chain break",
      (text: string) => text.replace(/[^\n]*quarantine-candidate[^\n]*/u, ""),
      "resume-journal-damaged",
    ],
    [
      "bad final checksum without a newline",
      (text: string) => text.trimEnd().replace("journal-stop", "journal-drop"),
      "resume-journal-damaged",
    ],
    [
      "malformed final record",
      (text: string) => `${text}{"payload":"torn`,
      "resume-journal-damaged",
    ],
    [
      "a final payload with an escaped slash",
      (text: string) => {
        const key = ',"payload":';
        return (
          text.slice(0, text.lastIndexOf(key) + key.length) + String.raw`"\/`
        );
      },
      "resume-journal-damaged",
    ],
    [
      "a closed junk payload with no checksum",
      (text: string) =>
        `${text.slice(0, text.lastIndexOf(',"payload":'))},"payload":"x"`,
      "resume-journal-damaged",
    ],
  ] as const)(
    "refuses %s before creating results",
    async (_name, corrupt, reason) => {
      await withJournals(
        async ({ priorPath, priorText, apply, resultsPath }) => {
          const changed = corrupt(priorText);
          if (changed === undefined) {
            await rm(priorPath);
          } else {
            await Bun.write(priorPath, changed);
          }
          const error = await rejectionOf(apply());
          expect(MaintenanceJournalError.is(error)).toBe(true);
          expect(error).toMatchObject({ reason });
          expect(await Bun.file(resultsPath).exists()).toBe(false);
        },
      );
    },
  );

  test("accepts a torn final frame after valid admission", async () => {
    await withJournals(async ({ priorPath, priorText }) => {
      const lines = priorText.trimEnd().split("\n");
      const frame = lines.pop() ?? "";
      const intact = `${lines.join("\n")}\n`;
      for (let cut = 1; cut < frame.length; cut++) {
        expect(
          readJournalRecords(intact + frame.slice(0, cut)).tornTailLine,
        ).toBe(lines.length + 1);
      }
      const torn = intact + frame.slice(0, -20);
      await Bun.write(priorPath, torn);
      await validateQuarantineResume(priorPath, scope);
      expect(await Bun.file(priorPath).text()).toBe(torn);
    });
  });

  test("recovers an exact torn byte segment without truncating and then permits resume", async () => {
    await withJournals(async ({ priorPath, priorText }) => {
      const { torn, evidence } = tornFixture(priorText);
      await Bun.write(priorPath, torn);
      await validateQuarantineResume(priorPath, scope);
      const recovery = await recoverJournal({
        path: priorPath,
        maxVariants: 1,
        signal: new AbortController().signal,
        readHeld: async () => new Set([`document:${celex}:en`]),
      });
      expect(recovery).toMatchObject({
        type: "journal-recovered",
        heldAtRecovery: 1,
      });
      const recovered = Buffer.from(await Bun.file(priorPath).arrayBuffer());
      expect(recovered.subarray(0, torn.length).equals(torn)).toBe(true);
      expect(
        readJournalRecords(recovered).records.at(-2)?.record,
      ).toMatchObject({
        type: "settled",
        recovered: true,
        recoveredTornSegment: evidence,
      });
      await validateQuarantineResume(priorPath, scope);
    });
  });

  test.each([
    "ordinary record",
    "interior junk",
    "missing evidence",
    "wrong hash",
    "two tears",
  ] as const)(
    "refuses damage with %s in quarantine recovery and resume",
    async (following) => {
      await withJournals(
        async ({ priorPath, priorText, apply, resultsPath }) => {
          const { torn, evidence } = tornFixture(priorText);
          const prefix =
            following === "interior junk"
              ? Buffer.concat([
                  torn.subarray(0, evidence.offset),
                  Buffer.from("interior junk"),
                ])
              : torn;
          await Bun.write(priorPath, prefix);
          const parsed = readJournalRecords(prefix);
          const file = await openJournalForRecovery(priorPath);
          try {
            if (following === "two tears") {
              await file.writeFile(
                Buffer.concat([
                  Buffer.from("\n"),
                  torn.subarray(evidence.offset),
                ]),
              );
            } else {
              const append = appendJournal(file, parsed.tail);
              await append({
                type:
                  following === "ordinary record"
                    ? "journal-stop"
                    : "journal-recovered",
                ...(following === "wrong hash"
                  ? {
                      recoveredTornSegment: {
                        ...evidence,
                        sha256: "0".repeat(64),
                      },
                    }
                  : {}),
              });
            }
          } finally {
            await file.close();
          }
          const beforeRecovery = await Bun.file(priorPath).bytes();
          expect(
            await rejectionOf(
              recoverJournal({
                path: priorPath,
                maxVariants: 1,
                signal: new AbortController().signal,
                readHeld: async () => {
                  throw new Error(
                    "Unrecoverable journals must be refused before reading held rows",
                  );
                },
              }),
            ),
          ).toMatchObject({
            reason: "resume-journal-damaged",
            message: expect.stringContaining("It cannot be made resumable."),
          });
          expect(await Bun.file(priorPath).bytes()).toEqual(beforeRecovery);
          expect(await rejectionOf(apply())).toMatchObject({
            reason: "resume-journal-damaged",
            message: expect.stringContaining("Start a new plan and journal."),
          });
          expect(await Bun.file(resultsPath).exists()).toBe(false);
        },
      );
    },
  );
});
