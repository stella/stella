import { expect, test } from "bun:test";

import { createApiClient } from "@stll/api-client";

import type { WebRoutes } from "@/generated/api-routes.gen";

import { unwrapApiResponse } from "../errors/api";
import { exportBlob } from "./export-blob";

const clauses = (response: Response) =>
  createApiClient<WebRoutes>("https://example.test", {
    fetcher: async () => response,
  }).v1.clauses;

test("decoded CSV is saved verbatim, including quoting and line endings", async () => {
  const csv = 'title,body\r\n"Úroky","a,b"\r\n';
  const response = new Response(csv, {
    headers: { "content-type": "text/csv" },
  });
  const data = unwrapApiResponse(
    await clauses(response).export.post({ format: "csv" }),
  );
  const file = exportBlob("csv", data);
  expect(file.type).toBe("text/csv; charset=utf-8");
  expect(await file.text()).toBe(csv);
  expect(() => exportBlob("json", data)).toThrow(
    "Expected a versioned JSON export",
  );
});

test("decoded JSON downloads preserve the document and cannot become CSV", async () => {
  const document = { version: 1, clauses: [{ title: "Úroky" }] };
  const data = unwrapApiResponse(
    await clauses(Response.json(document)).export.post({ format: "json" }),
  );
  const file = exportBlob("json", data, 2);
  expect(file.type).toBe("application/json; charset=utf-8");
  expect(await file.text()).toBe(JSON.stringify(document, null, 2));
  expect(() => exportBlob("csv", data)).toThrow("Expected CSV export text");
});
