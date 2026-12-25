import { afterEach, expect, test } from "bun:test";

Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });

const originalFetch = globalThis.fetch;
const { sendNumberSeriesCommand } = await import("./number-series");
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("number series create carries the submission intent header", async () => {
  const requests: Request[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(new Request(input, init));
      return Response.json({ id: "number-series", isDefault: true });
    },
    { preconnect: () => undefined },
  );
  await sendNumberSeriesCommand(
    {
      type: "create",
      values: {
        documentType: "invoice",
        name: "Invoices",
        pattern: "{YYYY}{SEQ}",
        padding: 4,
      },
    },
    { headers: { "Idempotency-Key": "create-intent" } },
  );
  expect(requests).toHaveLength(1);
  expect(requests.at(0)?.headers.get("Idempotency-Key")).toBe("create-intent");
});
