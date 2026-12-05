import { expect, test } from "bun:test";

import { type OutputFormat, renderResult } from "./output.js";

test("renders ARES licence rows and preserves the structured payload", () => {
  const payload = {
    type: "lookup",
    hit: {
      id: "99000016",
      details: {
        registry: "ares",
        company: {
          rzp: {
            status: "complete",
            asOf: "2026-12-02",
            licences: [
              {
                subject: "Obráběčství",
                kindCode: "R",
                status: "interrupted",
                startsOn: "1992-12-12",
              },
            ],
          },
        },
      },
    },
  };
  const display = (format: OutputFormat) => {
    const out: string[] = [];
    renderResult({
      plan: { kind: "single", payload },
      format,
      writers: {
        stdout: (text) => {
          out.push(text);
        },
        stderr: () => undefined,
      },
      allActive: false,
      width: 100,
    });
    return out.join("");
  };

  const rows = display("table").split("Trade licences (RŽP)").at(1);
  expect(rows).toContain("Obráběčství");
  expect(rows).toContain("interrupted");
  expect(JSON.parse(display("json"))).toEqual(payload);
});
