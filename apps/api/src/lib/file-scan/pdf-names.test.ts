import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { scanFile } from "@/api/lib/file-scan/scan";

const scan = async (body: string) => {
  const { verdict, findings } = Result.unwrap(
    await scanFile({
      buffer: new Uint8Array(Buffer.from(`%PDF-1.4\n${body}`, "latin1")),
      declaredMimeType: "application/pdf",
      fileName: "f.pdf",
    }),
  );
  return { verdict, rules: findings.map(({ rule }) => rule) };
};

const PASSED = { verdict: "pass" as const, rules: [] };
const LAUNCH_REFUSED = { verdict: "reject" as const, rules: ["pdf_launch"] };
const LAUNCH = "5 0 obj\n<< /S /Launch /F (a) >>\nendobj\n";

describe("names in a PDF's plain bytes", () => {
  test.each([
    "1 0 obj << /S /URI /URI (https://example.com/Web/JavaScript/Guide) >> endobj\n",
    "1 0 obj << /Title (HTML/JS Guide /Launch ) >> endobj\n",
    "1 0 obj (see /Launch ) endobj\n",
    "1 0 obj << /A <414a> /B [<41><<>>] /Title (see /Launch ) >> endobj\n",
    "1 0 obj << /Length 20 >> stream\n(see /Launch ) Tj\nendstream endobj\n",
    "1 0 obj << /Type /Metadata >> stream\n<dc:title>HTML/JS Guide</dc:title>\nendstream endobj\n",
  ])("are text in %s", async (body) => {
    expect(await scan(body)).toEqual(PASSED);
  });

  test("still count beside the same text", async () => {
    const link = "1 0 obj << /URI (https://example.com/Launch/) >> endobj\n";
    expect(await scan(link + LAUNCH)).toEqual(LAUNCH_REFUSED);
    expect(await scan(LAUNCH + link)).toEqual(LAUNCH_REFUSED);
  });

  test.each([
    ["a string", `1 0 obj << /A (\n${LAUNCH}) >> endobj\n`],
    [
      "a comment",
      `1 0 obj << /A 1 % ${LAUNCH.replaceAll("\n", " ")}\n >> endobj\n`,
    ],
    ["a stream", `1 0 obj << /A 1 >> stream\n${LAUNCH}endstream endobj\n`],
    [
      "a stream, as the file's own dictionary",
      "1 0 obj << /A 1 >> stream\ntrailer << /Root << /S /Launch >> >>\nendstream endobj\n",
    ],
    [
      "an array in a string",
      "1 0 obj (\n5 0 obj [ << /S /Launch >> ] endobj\n) endobj\n",
    ],
    [
      "a stream, packed without compression",
      "1 0 obj <<>> stream\n2 0 obj << /N 1 /First 4 >> stream\n3 0 << /S /Launch >>\nendstream endobj\nendstream endobj\n",
    ],
    [
      "a stream and is longer than is read",
      `1 0 obj <<>> stream\n2 0 obj [${" ".repeat(1_100_000)}<< /S /Launch >>]\nendstream endobj\n`,
    ],
    [
      "a stream and has brackets in a string",
      "1 0 obj <<>> stream\n2 0 obj << /X <]]> /S /Launch >>\nendstream endobj\n",
    ],
    [
      "a string that its own text closes",
      "1 0 obj << /A (2 0 obj [\\( ) /S /Launch /F (a) >> endobj\n",
    ],
  ])("count in an object that begins inside %s", async (_place, body) => {
    expect(await scan(body)).toEqual(LAUNCH_REFUSED);
  });

  test.each([
    ["no object holds them", "trailer << /S /Launch >>"],
    ["their object does not end", "1 0 obj << /A (see /Launch ) "],
    ["their string does not end", "1 0 obj << /A (see /Launch  >> endobj\n"],
    [
      "they are packed without compression",
      "1 0 obj << /N 1 /First 4 >> stream\n1 0 << /S /Launch >>\nendstream endobj\n",
    ],
    [
      "their object is longer than is read",
      `1 0 obj << /A (see /Launch ${" ".repeat(1_100_000)}) >> endobj\n`,
    ],
    ["they are in a comment", "1 0 obj << /A 1 % /Launch \n >> endobj\n"],
    [
      "a string in brackets may end elsewhere",
      "1 0 obj << /X <(> /S /Launch /F (a) /Y <)> >> endobj\n",
    ],
    [
      "brackets do not match",
      "1 0 obj << /X [ > /A (see /Launch ) ] >> endobj\n",
    ],
  ])("count when %s", async (_reason, body) => {
    expect((await scan(body)).rules).toContain("pdf_launch");
  });

  test("are read once in a long comment after an object", async () => {
    const body = `${LAUNCH}${"0obj 1 %".repeat(120_000)}\n1 `;
    expect((await scan(body)).rules).toContain("pdf_launch");
  });

  test.each([
    ["streams that do not end", "1 0 obj <<>> stream\n"],
    ["comments after an object", "0obj 1 %"],
    ["strings that do not end", "0 obj ("],
  ])("are read once in many %s", async (_what, part) => {
    const body = `${LAUNCH}${part.repeat(500_000)}${" ".repeat(50_000)}`;
    expect((await scan(body)).rules).toContain("pdf_launch");
  });

  test("a form named only in text does not excuse a script", async () => {
    const script = "5 0 obj << /S /JavaScript /JS (f) >> endobj\n";
    const text = "1 0 obj (/XFA /AcroForm ) endobj\n";
    expect((await scan(text + script)).verdict).toBe("reject");
  });
});
