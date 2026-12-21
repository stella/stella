import { expect, test } from "bun:test";

import {
  defectiveJunctions,
  settleWindows,
  storedWindow,
} from "../../version-windows";
import { getLegislationAdapter } from "../adapter-registry";
import { createPolishEliAdapter } from "./pl-eli";

const work = "DU/1964/93";
const earlier = "DU/2025/99";
const later = "DU/2025/1071";
const other = "MP/2024/1";
const config = { works: [work, other] };

const fixture = (override: Record<string, unknown> = {}) => {
  const calls: string[] = [];
  const pauses: number[] = [];
  const adapter = createPolishEliAdapter(
    async (url) => {
      calls.push(url);
      const ELI = url.split("/acts/")[1];
      const json =
        ELI === work || ELI === other
          ? {
              ELI,
              title: "Kodeks cywilny",
              type: "Ustawa",
              references: {
                "Inf. o tekście jednolitym": [
                  { id: later },
                  { id: earlier },
                  { id: later },
                ],
              },
            }
          : {
              ELI,
              legalStatusDate: ELI === earlier ? "2024-06-19" : "2025-07-24",
              promulgation: "2025-08-06",
              displayAddress: "Dz.U.",
              references: { "Tekst jednolity dla aktu": [{ id: work }] },
              texts: [
                { type: "U", fileName: "mutable.pdf" },
                { type: "T", fileName: "snapshot.pdf" },
              ],
              ...override,
            };
      return new TextEncoder().encode(
        url.endsWith(".pdf") ? "PDF" : JSON.stringify(json),
      );
    },
    async (bytes) => new TextDecoder().decode(bytes),
    async () => {
      pauses.push(calls.length);
    },
  );
  return { adapter, calls, pauses };
};

test("Sejm links frozen notices to one work and leaves unsupported days open", async () => {
  const { adapter, calls, pauses } = fixture();
  expect(getLegislationAdapter(adapter.key)?.key).toBe(adapter.key);
  const first = (await adapter.fetchPage(null, config, undefined)).unwrap();
  const second = (
    await adapter.fetchPage(first.nextCursor, config, undefined)
  ).unwrap();
  expect(first.documents.at(0)?.version).toEqual({
    type: "consolidation",
    validFrom: "2024-06-19",
    end: { type: "last-day-in-force", on: "2024-06-19" },
  });
  const windows = [...second.documents, ...first.documents].map((document) => {
    expect(document.status).toBe("unknown");
    const { versionValidFrom, versionValidTo } = storedWindow(document.version);
    if (!versionValidFrom) {
      throw new TypeError("Expected dated consolidation");
    }
    return {
      validFrom: versionValidFrom,
      validTo: versionValidTo,
      closedBySuccessor: false,
    };
  });
  expect(settleWindows(windows)).toEqual(windows);
  expect(defectiveJunctions(windows)).toEqual([]);
  expect(windows.map((window) => window.validTo)).toEqual([
    "2025-07-25",
    "2024-06-20",
  ]);
  expect(second.documents.at(0)?.eli).toEqual(first.documents.at(0)?.eli);
  expect(second.documents.at(0)?.expression?.publisherId).not.toEqual(
    first.documents.at(0)?.expression?.publisherId,
  );
  expect(pauses).toEqual([1, 2, 4, 5]);
  expect(second.nextCursor).toBe(JSON.stringify({ work: other }));
  expect(calls.filter((url) => url.endsWith(".pdf"))).toEqual(
    [earlier, later].map(
      (id) => `https://api.sejm.gov.pl/eli/acts/${id}/text/T/snapshot.pdf`,
    ),
  );
  expect(
    (await adapter.fetchPage(first.nextCursor, config, undefined)).unwrap(),
  ).toEqual(second);
  const third = fixture({
    references: { "Tekst jednolity dla aktu": [{ id: other }] },
  });
  expect(
    (await third.adapter.fetchPage(second.nextCursor, config, undefined))
      .unwrap()
      .documents.at(0)?.eli,
  ).toBe("/eli/pl/MP/2024/1");
});

test.each([
  { displayAddress: "  " },
  { legalStatusDate: "2025-02-31" },
  { ELI: later },
  { references: { "Tekst jednolity dla aktu": [{ id: other }] } },
  { texts: [{ type: "U", fileName: "mutable.pdf" }] },
  { texts: [{ type: "T", fileName: "../redirect.pdf" }] },
])(
  "refuses an ungrounded notice before downloading a PDF %j",
  async (override) => {
    const { adapter, calls } = fixture(override);
    expect((await adapter.fetchPage(null, config, undefined)).isErr()).toBe(
      true,
    );
    expect(calls).toHaveLength(2);
  },
);

test("a failed request receives the active checkpoint", async () => {
  const cursor = JSON.stringify({ work, notice: later });
  const requests: (string | null)[] = [];
  const adapter = createPolishEliAdapter(async (_url, _signal, active) => {
    requests.push(active);
    return new Uint8Array();
  });
  const result = await adapter.fetchPage(cursor, config);
  expect(requests).toEqual([cursor]);
  expect(result.isErr() && result.error.cursor).toBe(cursor);
});
