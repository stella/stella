import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import {
  brotliCompressSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";

import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";
import type { SafeOutboundFetchResponse } from "@/api/lib/safe-outbound-fetch";
import { createNativeUrlFetcher } from "@/api/lib/web-search/native-reader";
import type { PdfTextOutcome } from "@/api/lib/web-search/native-reader";
import { HtmlReadFailed } from "@/api/lib/web-search/page-reader/main-content";

type FetchBytes = typeof safeOutboundFetchBytes;
type FetchBytesOptions = Parameters<FetchBytes>[0];

const PAGE = "https://pravni-clanky.invalid/clanky/vyklad";

const response = (
  status: number,
  headers: Record<string, string>,
  body: string | Uint8Array = "",
): SafeOutboundFetchResponse => {
  const bytes =
    typeof body === "string" ? new TextEncoder().encode(body) : body;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers),
    body: bytes.slice().buffer,
  };
};

type Exchange = {
  respond: (options: FetchBytesOptions) => ReturnType<FetchBytes>;
  requests: FetchBytesOptions[];
};

const serve = (
  byUrl: Record<string, SafeOutboundFetchResponse | SafeOutboundFetchError>,
): Exchange => {
  const requests: FetchBytesOptions[] = [];
  return {
    requests,
    respond: async (options) => {
      requests.push(options);
      const answer = byUrl[String(options.url)];
      if (answer === undefined) {
        return Result.err(
          new SafeOutboundFetchError({ message: "URL host is not allowed" }),
        );
      }
      return SafeOutboundFetchError.is(answer)
        ? Result.err(answer)
        : Result.ok(answer);
    },
  };
};

const read = async ({
  exchange,
  url = PAGE,
  maxChars = 5000,
  pdfText = async () => ({ type: "unreadable" }),
  ...pageReading
}: {
  exchange: Exchange;
  url?: string;
  maxChars?: number;
  pdfText?: (bytes: Uint8Array) => Promise<PdfTextOutcome>;
} & Pick<
  NonNullable<Parameters<typeof createNativeUrlFetcher>[0]>,
  "extractPage" | "captureReadFailure"
>) =>
  await createNativeUrlFetcher({
    fetchBytes: exchange.respond,
    readPdfText: pdfText,
    ...pageReading,
  }).fetch({
    url,
    maxChars,
    signal: new AbortController().signal,
    permit: grantThirdPartyOutboundPermit(),
  });

const ARTICLE_HTML = `<html lang="de"><head><title>Auslegung von Mietverträgen</title></head><body><nav><a href="/">Start</a></nav><article><p>Das Landgericht hat entschieden, dass eine Kündigung per E-Mail nicht der vereinbarten Schriftform genügt, wenn der Mietvertrag ausdrücklich eine eigenhändige Unterschrift verlangt.</p><p>Die Mieterin durfte deshalb in der Wohnung bleiben, und der Vermieter konnte keine Nutzungsentschädigung für die Zeit nach dem genannten Termin verlangen.</p></article></body></html>`;

describe("native page reader", () => {
  test("asks for Markdown first and reads an HTML page's main content", async () => {
    const exchange = serve({
      [PAGE]: response(
        200,
        { "content-type": "text/html; charset=utf-8" },
        ARTICLE_HTML,
      ),
    });
    const result = await read({ exchange });
    expect(result).toMatchObject({
      status: "ok",
      url: PAGE,
      provider: "native",
      title: "Auslegung von Mietverträgen",
      language: "de",
      truncated: false,
    });
    expect(result.status === "ok" ? result.content : "").toContain(
      "Das Landgericht hat entschieden",
    );
    expect(result.status === "ok" ? result.content : "").not.toContain("Start");
    expect(exchange.requests).toHaveLength(1);
    expect(exchange.requests.at(0)?.headers).toMatchObject({
      Accept:
        "text/markdown, text/plain;q=0.9, text/html;q=0.8, application/pdf;q=0.7",
    });
    expect(exchange.requests.at(0)?.redirect).toBe("manual");
  });

  test("passes Markdown and plain text through, cut to the requested length", async () => {
    const markdown = "# Výklad\n\nText článku o výkladu smluv.";
    expect(
      await read({
        exchange: serve({
          [PAGE]: response(200, { "content-type": "text/markdown" }, markdown),
        }),
      }),
    ).toMatchObject({ status: "ok", content: markdown, truncated: false });
    expect(
      await read({
        exchange: serve({
          [PAGE]: response(200, { "content-type": "text/plain" }, "abcdefgh"),
        }),
        maxChars: 5,
      }),
    ).toMatchObject({ status: "ok", content: "abcde", truncated: true });
  });

  test("decodes the charset a page declares", async () => {
    // "Žaloba" in windows-1250.
    const bytes = new Uint8Array([0x8e, 0x61, 0x6c, 0x6f, 0x62, 0x61]);
    expect(
      await read({
        exchange: serve({
          [PAGE]: response(
            200,
            { "content-type": "text/plain; charset=windows-1250" },
            bytes,
          ),
        }),
      }),
    ).toMatchObject({ status: "ok", content: "Žaloba" });
  });

  test("routes PDFs to the PDF text reader, by type or by the file's signature", async () => {
    const pdfBytes = new TextEncoder().encode("%PDF-1.7 body");
    const seen: Uint8Array[] = [];
    const pdfText = async (bytes: Uint8Array): Promise<PdfTextOutcome> => {
      seen.push(bytes);
      return { type: "text", text: "Článek 1\nPředmět smlouvy" };
    };
    for (const contentType of ["application/pdf", "application/octet-stream"]) {
      expect(
        await read({
          exchange: serve({
            [PAGE]: response(200, { "content-type": contentType }, pdfBytes),
          }),
          pdfText,
        }),
      ).toMatchObject({
        status: "ok",
        content: "Článek 1\nPředmět smlouvy",
      });
    }
    expect(seen).toEqual([pdfBytes, pdfBytes]);
  });

  test("a PDF without a text layer is reported unreadable, not empty", async () => {
    expect(
      await read({
        exchange: serve({
          [PAGE]: response(200, { "content-type": "application/pdf" }, "%PDF-"),
        }),
        pdfText: async () => ({ type: "text", text: "  \n " }),
      }),
    ).toMatchObject({ status: "unreadable" });
  });

  test("other content types are unsupported", async () => {
    expect(
      await read({
        exchange: serve({
          [PAGE]: response(200, { "content-type": "image/png" }, "png"),
        }),
      }),
    ).toMatchObject({ status: "unsupported_type", contentType: "image/png" });
  });

  test("follows redirects through the transport, one validated hop at a time", async () => {
    const moved = "https://pravni-clanky.invalid/archiv/vyklad";
    const exchange = serve({
      [PAGE]: response(301, { location: "/archiv/vyklad" }),
      [moved]: response(200, { "content-type": "text/plain" }, "Archiv"),
    });
    expect(await read({ exchange })).toMatchObject({
      status: "ok",
      url: moved,
      content: "Archiv",
    });
    expect(exchange.requests.map(({ url }) => String(url))).toEqual([
      PAGE,
      moved,
    ]);
  });

  test("a redirect loop ends as unreachable", async () => {
    const exchange = serve({
      [PAGE]: response(302, { location: PAGE }),
    });
    expect(await read({ exchange })).toMatchObject({ status: "unreachable" });
  });

  test("maps HTTP and transport failures to outcomes with a next step", async () => {
    const cases = [
      [response(404, {}), "http_error"],
      [new SafeOutboundFetchError({ message: "Request timed out" }), "timeout"],
      [
        new SafeOutboundFetchError({
          message: "Response body exceeded size limit",
        }),
        "too_large",
      ],
      [
        new SafeOutboundFetchError({ message: "URL host is not allowed" }),
        "blocked",
      ],
      [
        new SafeOutboundFetchError({
          message: "URL host could not be resolved",
          cause: "ENOTFOUND",
        }),
        "unreachable",
      ],
    ] as const;
    for (const [answer, status] of cases) {
      const result = await read({ exchange: serve({ [PAGE]: answer }) });
      expect(result.status).toBe(status);
      expect(result.status === "ok" ? "" : result.hint).not.toBe("");
    }
  });

  test("a JavaScript app shell asks for a browser", async () => {
    expect(
      await read({
        exchange: serve({
          [PAGE]: response(
            200,
            { "content-type": "text/html" },
            '<html><head><title>Portál</title></head><body><div id="app"></div><script src="/app.js"></script></body></html>',
          ),
        }),
      }),
    ).toMatchObject({ status: "requires_browser", title: "Portál" });
  });

  test("a page the server compressed anyway is decoded, within the byte cap", async () => {
    const text = "Text článku o výkladu smluv.";
    const encoded = new TextEncoder().encode(text);
    const bomb = new Uint8Array(9 * 1024 * 1024);
    const codings = [
      ["gzip", gzipSync],
      ["x-gzip", gzipSync],
      ["deflate", deflateSync],
      ["br", brotliCompressSync],
      ["zstd", zstdCompressSync],
    ] as const;
    const readEncoded = async (coding: string, body: Uint8Array) =>
      await read({
        exchange: serve({
          [PAGE]: response(
            200,
            { "content-type": "text/plain", "content-encoding": coding },
            body,
          ),
        }),
      });
    for (const [coding, compress] of codings) {
      expect(await readEncoded(coding, compress(encoded))).toMatchObject({
        status: "ok",
        content: text,
      });
      expect(await readEncoded(coding, compress(bomb))).toMatchObject({
        status: "too_large",
      });
    }
    // Codings are listed in the order applied, so the last is undone first.
    expect(
      await readEncoded("gzip, br", brotliCompressSync(gzipSync(encoded))),
    ).toMatchObject({ status: "ok", content: text });
    expect(
      await readEncoded(
        "gzip, gzip",
        gzipSync(gzipSync(new Uint8Array(6 * 1024 * 1024))),
      ),
    ).toMatchObject({ status: "ok" });
    const chainedBomb = gzipSync(gzipSync(bomb));
    expect(await readEncoded("gzip, gzip", chainedBomb)).toMatchObject({
      status: "too_large",
    });
  });

  test("a body compressed more times than a server ever needs is not undone", async () => {
    const result = await read({
      exchange: serve({
        [PAGE]: response(
          200,
          {
            "content-type": "text/plain",
            "content-encoding": "gzip, gzip, gzip",
          },
          gzipSync(gzipSync(gzipSync(new TextEncoder().encode("Text")))),
        ),
      }),
    });
    expect(result).toMatchObject({ status: "unreadable" });
  });

  test("a page the HTML tooling fails on is unreadable and reported, not thrown", async () => {
    const failure = new HtmlReadFailed({
      message: "The HTML parser failed on a page",
      cause: new RangeError("unexpected"),
    });
    const captured: HtmlReadFailed[] = [];
    const result = await read({
      exchange: serve({
        [PAGE]: response(200, { "content-type": "text/html" }, ARTICLE_HTML),
      }),
      extractPage: () => ({ type: "unparseable", error: failure }),
      captureReadFailure: (error) => {
        captured.push(error);
      },
    });
    expect(result).toMatchObject({ status: "unreadable" });
    expect(result.status === "ok" ? "" : result.hint).not.toBe("");
    expect(captured).toEqual([failure]);
  });

  test("a coding the reader cannot undo is unreadable, never passed on as text", async () => {
    for (const [coding, body] of [
      ["compress", "\u001f\u009d binary"],
      ["gzip", "not gzip at all"],
    ] as const) {
      const result = await read({
        exchange: serve({
          [PAGE]: response(
            200,
            { "content-type": "text/plain", "content-encoding": coding },
            body,
          ),
        }),
      });
      expect(result).toMatchObject({ status: "unreadable" });
      expect(result.status === "ok" ? "" : result.hint).toContain(coding);
    }
  });

  test("a redirect to a private address or to plain HTTP is refused", async () => {
    for (const target of [
      "https://10.0.0.1/admin",
      "https://[::1]/admin",
      "http://pravni-clanky.invalid/vyklad",
    ]) {
      const result = await createNativeUrlFetcher({
        // The first hop is served here; the redirect target goes through the
        // real transport, which validates every hop.
        fetchBytes: async (options) =>
          String(options.url) === PAGE
            ? Result.ok(response(302, { location: target }))
            : await safeOutboundFetchBytes(options),
      }).fetch({
        url: PAGE,
        maxChars: 5000,
        signal: new AbortController().signal,
        permit: grantThirdPartyOutboundPermit(),
      });
      expect(result).toMatchObject({
        status: "blocked",
        reason: "unsafe_destination",
      });
    }
  });

  test("a busy PDF reader says when to retry", async () => {
    expect(
      await read({
        exchange: serve({
          [PAGE]: response(200, { "content-type": "application/pdf" }, "%PDF-"),
        }),
        pdfText: async () => ({ type: "busy", retryAfterMs: 2500 }),
      }),
    ).toMatchObject({ status: "busy", retryAfterMs: 2500 });
  });

  test("a page with no text at all is unreadable, not an empty success", async () => {
    expect(
      await read({
        exchange: serve({
          [PAGE]: response(
            200,
            { "content-type": "text/html" },
            "<html><body><img src=/scan.png></body></html>",
          ),
        }),
      }),
    ).toMatchObject({ status: "unreadable" });
  });
});
