import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  type StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";

import { reparseEcjQuarantine } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { parseTipOptions } from "@/api/scripts/eu-ecj-maintenance";
import { recoverJournal } from "@/api/scripts/eu-ecj-maintenance/journal";
import {
  appendJournal,
  createJournal,
  journalOwner,
} from "@/api/scripts/eu-ecj-maintenance/journal-file";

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
    expect(recovered.result.sourceDocumentId).toBe(quarantine.sourceDocumentId);
    expect(recovered.result.ecli).toBe("ECLI:EU:C:2024:49");
    expect(recovered.result.court).toBe("Court of Justice");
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
