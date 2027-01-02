import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { deflateSync } from "node:zlib";

import { UNSCANNED_CONTENT_WARNING } from "@stll/api-contract/file-scan-warnings";

import { createPdfObjectScanner } from "@/api/lib/file-scan/pdf-objects";
import { scanFile } from "@/api/lib/file-scan/scan";

const latin1 = (text: string) => Buffer.from(text, "latin1");

const joined = (...parts: (string | Uint8Array)[]) =>
  new Uint8Array(
    Buffer.concat(
      parts.map((part) => (typeof part === "string" ? latin1(part) : part)),
    ),
  );

/** The content of an object stream, its offsets first. */
const packed = (objects: readonly string[]) => {
  let offset = 0;
  const pairs = objects.map((object, index) => {
    const pair = `${index + 10} ${offset}`;
    offset += object.length + 1;
    return pair;
  });
  const header = `${pairs.join(" ")} `;
  return {
    keys: `/N ${objects.length} /First ${header.length}`,
    content: latin1(header + objects.join(" ")),
  };
};

type Shape = {
  /** The whole object up to the data, given `/N` and `/First`. */
  head?: (keys: string) => string;
  encode?: (content: Buffer) => Uint8Array;
};

const FLATE = "/Filter /FlateDecode";

/** A PDF with one object stream that packs `objects`. */
const pdf = (
  objects: readonly string[],
  {
    head = (keys) => `5 0 obj\n<< /Type /ObjStm ${keys} ${FLATE} >>\nstream\n`,
    encode = deflateSync,
  }: Shape = {},
) => {
  const { keys, content } = packed(objects);
  return joined(
    "%PDF-1.5\n",
    head(keys),
    encode(content),
    "\nendstream\nendobj\n%%EOF\n",
  );
};

const withEntries = (entries: string): Shape => ({
  head: (keys) => `5 0 obj\n<< ${keys} ${entries} >>\nstream\n`,
});

const scan = async (buffer: Uint8Array) => {
  const { verdict, findings } = Result.unwrap(
    await scanFile({
      buffer,
      declaredMimeType: "application/pdf",
      fileName: "f.pdf",
    }),
  );
  return { verdict, rules: findings.map(({ rule }) => rule) };
};

const SCRIPT = "<< /S /JavaScript /JS (app.alert(1)) >>";
const LAUNCH = "<< /S /Launch /F (a) >>";
const FORM = "<< /AcroForm 3 0 R >>";

const PASSED = { verdict: "pass" as const, rules: [] };
const LAUNCH_REFUSED = { verdict: "reject" as const, rules: ["pdf_launch"] };
const FORM_WARNED = { verdict: "warn" as const, rules: ["pdf_form_script"] };

describe("actions in PDF object streams", () => {
  test.each([
    [SCRIPT, ["pdf_javascript_js", "pdf_javascript_full"]],
    ["<< /S /JavaScript >>", ["pdf_javascript_full"]],
    [LAUNCH, ["pdf_launch"]],
    [`${LAUNCH.slice(0, -2)} /X ${FORM} >>`, ["pdf_launch"]],
    ["/Launch", ["pdf_launch"]],
    ["<< /S /L#61unch >>", ["pdf_launch"]],
  ])("refuses %s", async (object, rules) => {
    expect(await scan(pdf([object]))).toEqual({ verdict: "reject", rules });
  });

  test.each([
    ["/SubmitForm", "pdf_submit_form"],
    ["/GoToR", "pdf_goto_remote"],
    ["/GoToE", "pdf_goto_embedded"],
    ["/RichMedia", "pdf_rich_media"],
  ])("warns about %s", async (action, rule) => {
    expect(await scan(pdf([`<< /S ${action} >>`]))).toEqual({
      verdict: "warn",
      rules: [rule],
    });
  });

  test("warns about the scripts of a form, wherever the form stands", async () => {
    expect(await scan(pdf([FORM, SCRIPT]))).toEqual(FORM_WARNED);
    expect(await scan(joined(pdf([FORM]), pdf([SCRIPT])))).toEqual(FORM_WARNED);
    expect(await scan(joined(pdf([SCRIPT]), FORM))).toEqual(FORM_WARNED);
  });

  test("a form named only in a title does not excuse a script", async () => {
    const title = "1 0 obj << /Title (an /AcroForm here) >> endobj\n";
    const { verdict } = await scan(joined("%PDF-1.5\n", title, pdf([SCRIPT])));
    expect(verdict).toBe("reject");
  });

  test("a packed form does not excuse a script in plain sight", async () => {
    const form = pdf(["<< /AcroForm << /XFA 3 0 R >> >>"]);
    expect((await scan(joined(form, SCRIPT))).verdict).toBe("reject");
  });

  test.each([
    "<< /S /URI /URI (https://example.com/Web/JavaScript/Guide) >>",
    "<< /Title (HTML/JS Guide /Launch ) >>",
    String.raw`<< /Title (a \) /Launch ) >>`,
    "<< /Title (a (b) /Launch ) >>",
    "<< /A 1 % /Launch \n >>",
    "<< /Type /Catalog /OpenAction [3 0 R /Fit] /URI (https://example.com) >>",
    "<< /Type /Font /BaseFont /JSUIQA+Arial >>",
    "<< /AcroForm << /Fields [] >> >>",
  ])("passes ordinary objects: %s", async (object) => {
    expect(await scan(pdf([object]))).toEqual(PASSED);
  });

  test("reads each object from its own offset", async () => {
    // The open bracket belongs to no object, so it hides none.
    const content = latin1(`1 0 2 ${"<< >> ( ".length} << >> ( ${LAUNCH}`);
    const first = content.indexOf("<<");
    expect(
      await scan(
        joined(
          `%PDF-1.5\n5 0 obj << /N 2 /First ${first} ${FLATE} >> stream\n`,
          deflateSync(content),
        ),
      ),
    ).toEqual(LAUNCH_REFUSED);
  });

  test("counts the objects, whatever `/First` claims", async () => {
    const content = latin1(`1 4 ${LAUNCH}`);
    expect(
      await scan(
        joined(
          `%PDF-1.5\n5 0 obj << /N 1 /First 0 ${FLATE} >> stream\n`,
          deflateSync(content),
        ),
      ),
    ).toEqual(LAUNCH_REFUSED);
  });
});

describe("finding PDF object streams", () => {
  test.each([
    "/Filter/FlateDecode/Type/ObjStm",
    "/Filter [ /FlateDecode ]",
    "/Filter /Fl /Type /Obj#53tm",
    "/Filter /Flate#44ecode /DecodeParms << /Predictor 1 >>",
    "/Filter % comment\n /FlateDecode",
    "/Note (>>stream) /Filter /FlateDecode",
    "/Note (/Filter /None) /Filter /FlateDecode",
    "/Filter /FlateDecode % obj\n /Note (my obj <<)",
    "/Filter /FlateDecode /Extra << /Filter /LZWDecode >>",
    `/Note (${" ".repeat(10_000)}) /Filter /FlateDecode`,
  ])("with the entries %s", async (entries) => {
    expect(await scan(pdf([LAUNCH], withEntries(entries)))).toEqual(
      LAUNCH_REFUSED,
    );
  });

  test.each([
    (keys: string) => `5 0 obj<<${keys}${FLATE}>>stream\r\n`,
    (keys: string) => `5 0 obj << ${keys} ${FLATE} >> % note\nstream\r\n`,
    (keys: string) => `5 0 obj % note\n << ${keys} ${FLATE} >>\n\nstream \n`,
    (keys: string) =>
      `4 0 obj << /Filter /DCTDecode /Note (/ObjStm) >> endobj\n5 0 obj << ${keys} ${FLATE} >> stream\n`,
  ])("written in form %#", async (head) => {
    expect(await scan(pdf([LAUNCH], { head }))).toEqual(LAUNCH_REFUSED);
  });

  test("before damage and with a wrong checksum", async () => {
    const padded = [LAUNCH, " ".repeat(200)];
    const cut = (content: Buffer) =>
      deflateSync(content, { level: 0 }).subarray(0, 60);
    const unchecked = (content: Buffer) =>
      deflateSync(content).fill(0, deflateSync(content).length - 4);
    for (const encode of [cut, unchecked]) {
      expect(await scan(pdf(padded, { encode }))).toEqual(LAUNCH_REFUSED);
    }
  });

  test("after an unreadable one", async () => {
    const unreadable = pdf([""], { encode: () => Buffer.alloc(64, 0xff) });
    expect(await scan(unreadable)).toEqual(PASSED);
    expect(await scan(joined(unreadable, pdf([LAUNCH])))).toEqual(
      LAUNCH_REFUSED,
    );
  });

  test("without a filter the plain rules decide", async () => {
    const plain: Shape = { ...withEntries(""), encode: (content) => content };
    expect(await scan(pdf([LAUNCH], plain))).toEqual(LAUNCH_REFUSED);
    expect(await scan(pdf(["<< >>"], plain))).toEqual(PASSED);
  });

  test.each([
    "/Filter [/ASCIIHexDecode /FlateDecode]",
    "/Filter /LZWDecode",
    "/Filter 9 0 R",
    "/Filter /FlateDecode /Filter /LZWDecode",
    "/Filter /FlateDecode /N 9",
    "/Filter /FlateDecode /DecodeParms << /Predictor 12 >>",
    "/Filter /FlateDecode /DecodeParms << /Ignored << /Predictor 1 >> /Predictor 12 >>",
    "/Filter /FlateDecode /DecodeParms [<< /Predictor 1 0 R >>]",
    "/Filter /FlateDecode /DecodeParms 9 0 R",
  ])("says that it could not read one with %s", async (entries) => {
    const { verdict, findings } = Result.unwrap(
      await scanFile({
        buffer: pdf([LAUNCH], withEntries(entries)),
        declaredMimeType: "application/pdf",
        fileName: "f.pdf",
      }),
    );
    expect(verdict).toBe("warn");
    expect(findings.map(({ message }) => message)).toEqual([
      UNSCANNED_CONTENT_WARNING.unsupportedCompression,
    ]);
  });
});

describe("limits of the PDF object scan", () => {
  const AMPLE = {
    maxTotalInflatedBytes: 1_000_000,
    maxStreamInflatedBytes: 1_000_000,
    timeBudgetMs: 30_000,
  };

  test.each([
    { ...AMPLE, maxTotalInflatedBytes: 50_000 },
    { ...AMPLE, maxStreamInflatedBytes: 50_000 },
    { ...AMPLE, timeBudgetMs: 5 },
  ])("refuses a PDF past %o", async (budget) => {
    let clock = 0;
    const scanner = createPdfObjectScanner(budget, () => (clock += 10));
    expect(await scanner.scan(pdf([" ".repeat(100_000)]))).toEqual([
      expect.objectContaining({ rule: "pdf-inspection-budget" }),
    ]);
  });

  const MANY = 20_000;
  const array = `[${"1 ".repeat(50_000)}]`;
  test.each([
    [
      "objects at one offset",
      () => {
        const pairs = Array.from({ length: MANY }, (_, at) => `${at} 0`);
        const header = `${pairs.join(" ")} `;
        return joined(
          `%PDF-1.5\n5 0 obj << /N ${MANY} /First ${header.length} ${FLATE} >> stream\n`,
          deflateSync(latin1(header + array)),
        );
      },
    ],
    [
      "dictionaries inside each other",
      () => joined("%PDF-1.5\n", "0 obj<< ".repeat(MANY), "a ".repeat(550_000)),
    ],
    [
      "strings inside each other",
      () => joined("%PDF-1.5\n", "0 obj<<(".repeat(MANY), "a ".repeat(550_000)),
    ],
    [
      "comments inside each other",
      () =>
        joined("%PDF-1.5\n", "0 obj<<>>%".repeat(MANY), "a ".repeat(550_000)),
    ],
  ])("refuses a file that has %s read over and over", async (_name, file) => {
    // The clock stands still, so the time budget cannot be what ends it.
    const scanner = createPdfObjectScanner(AMPLE, () => 0);
    expect(await scanner.scan(file())).toEqual([
      expect.objectContaining({ rule: "pdf-inspection-budget" }),
    ]);
  });

  test("says that it did not read a dictionary without a near end", async () => {
    const long = `1 0 obj << /Note (${" ".repeat(1_100_000)}) >>`;
    expect((await scan(joined("%PDF-1.5\n", long))).verdict).toBe("warn");
    expect(await scan(joined("%PDF-1.5\n", "1 0 obj << /A"))).toEqual(PASSED);
  });

  test("leaves other work its turn", async () => {
    const scanner = createPdfObjectScanner(AMPLE);
    let finished = false;
    const scanning = (async () => {
      const matches = await scanner.scan(
        joined("%PDF-1.5\n", "1 0 obj << /A 1 >> stream\n".repeat(50_000)),
      );
      finished = true;
      return matches;
    })();
    await setImmediate();
    expect(finished).toBe(false);
    expect(await scanning).toEqual([]);
  });
});
