import { expect, test } from "bun:test";

const HANDLERS = `${import.meta.dir}/../handlers`;

/** Raw JSON a route may send: its route declares no media type, or every one
 *  is a refusal, which no declared media type covers. */
const RAW_JSON_ANSWERS = [
  // The webhook sender reads the status alone; the route declares no type.
  "hosted-usage-webhook/receive.ts",
  // Answers in another protocol's envelope, outside `encodeAnswer`.
  "mcp/transport-rate-limit.ts",
  // Refusals (400, 422) beside the filled document.
  "templates/fill.ts",
];

// A raw `Response` skips the route's response schemas, and a route that
// declares a media type answers 500 for one of another type. A handler
// answers JSON as a value, with `status(...)` for a status of its own.
test("handlers answer JSON as a value, not as a raw response", async () => {
  const raw: string[] = [];
  for await (const file of new Bun.Glob("**/*.ts").scan(HANDLERS)) {
    if (file.endsWith(".test.ts")) {
      continue;
    }
    const source = await Bun.file(`${HANDLERS}/${file}`).text();
    if (/\bResponse\.json\(|new Response\(\s*JSON\.stringify\(/u.test(source)) {
      raw.push(file);
    }
  }
  expect(raw.toSorted()).toEqual(RAW_JSON_ANSWERS);
});
