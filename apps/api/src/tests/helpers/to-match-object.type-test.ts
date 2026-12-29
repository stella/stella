import { expect } from "bun:test";

const actual = expect({});
declare const maybeAt: Date | null;

// @ts-expect-error any other date would match
actual.toMatchObject({ at: new Date(0) });
// @ts-expect-error a date that may be missing is still a date
actual.toMatchObject({ at: maybeAt });
// @ts-expect-error any other error would match, whatever its class
actual.toMatchObject({ cause: new TypeError("refused") });
// @ts-expect-error any other map would match
actual.toMatchObject({ byId: new Map([["a", 1]]) });
// @ts-expect-error any other set would match
actual.toMatchObject({ ids: new Set(["a"]) });
// @ts-expect-error any other pattern would match
actual.toMatchObject({ pattern: /a/u });
// @ts-expect-error any other bytes would match
actual.toMatchObject({ body: new ArrayBuffer(1) });
// @ts-expect-error a view without items is not compared, unlike a Uint8Array
actual.toMatchObject({ body: new DataView(new ArrayBuffer(1)) });
// @ts-expect-error any other headers would match
actual.toMatchObject({ headers: new Headers({ accept: "text/plain" }) });
// @ts-expect-error any other query would match
actual.toMatchObject({ query: new URLSearchParams("page=1") });
// @ts-expect-error any other form would match
actual.toMatchObject({ form: new FormData() });
// @ts-expect-error a response with another body would match
actual.toMatchObject({ response: new Response("refused") });
// @ts-expect-error a request with another body would match
actual.toMatchObject({ request: new Request("https://example.test") });
// @ts-expect-error a file with other content of the same size would match
actual.toMatchObject({ file: new File(["a"], "a.txt") });
// @ts-expect-error any other promise would match
actual.toMatchObject({ done: Promise.resolve(1) });
// @ts-expect-error in a nested object or a list as well
actual.toMatchObject({ rows: [{ id: "a", at: new Date(0) }] });
// @ts-expect-error a field of any type does not hide the date beside it
actual.toMatchObject({ id: expect.anything(), at: new Date(0) });

actual.toMatchObject({
  id: "a",
  count: 1n,
  missing: null,
  rows: [{ id: "a", bytes: new Uint8Array(1) }],
});
actual.toMatchObject({ error: { name: "TypeError", message: "refused" } });
actual.toMatchObject({ url: new URL("https://example.test") });
