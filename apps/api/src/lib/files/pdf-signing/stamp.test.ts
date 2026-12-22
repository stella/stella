import { beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { inflateSync } from "node:zlib";

import { pdfObjects, pdfStream } from "@stll/pdf-engine/test-fixture";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { openDarklineDocument } from "@/api/lib/files/darkline-document";
import { openSigningEditor } from "@/api/lib/files/darkline-page-editor";
import { pdfFillColor, pdfStrokeColor } from "@/api/lib/files/pdf-color";
import {
  applySignature,
  captureSigningDigest,
  signaturePlaceholderSize,
} from "@/api/lib/files/pdf-signing/sign-pdf";
import {
  formatStampTime,
  PdfSigningStampError,
  placeStamp,
  STAMP_SIZE_LIMITS,
} from "@/api/lib/files/pdf-signing/stamp";
import type {
  SignatureStamp,
  StampRotation,
} from "@/api/lib/files/pdf-signing/stamp";
import {
  STAMP_BRAND_BLUE,
  STAMP_DETAIL_COLOR,
  STAMP_NAME_COLOR,
} from "@/api/lib/files/pdf-signing/stamp-colors";
import {
  STELLA_MARK_HEIGHT,
  STELLA_MARK_WIDTH,
} from "@/api/lib/files/pdf-signing/stamp-mark";
import { settled } from "@/api/tests/helpers/settled";
import { readSignatureIntegrity } from "@/api/tests/helpers/signed-pdf";
import {
  createTestCertificate,
  createTestRsaKeyPool,
} from "@/api/tests/helpers/test-pki";

const keyPool = createTestRsaKeyPool();
beforeEach(() => keyPool.reset());

const SIGNING_TIME = new Date("2026-06-01T12:00:00.000Z");
/** DigestInfo header for SHA-256, RFC 8017 9.2 step 2. */
const SHA256_DIGEST_INFO_PREFIX = Buffer.from(
  "3031300d060960864801650304020105000420",
  "hex",
);

type PageGeometry = {
  inherited?: Readonly<Record<string, string | number>>;
  own?: Readonly<Record<string, string | number>>;
  references?: string[];
};

const boxArray = (values: readonly number[]) => `[${values.join(" ")}]`;

const geometryBytes = ({
  inherited = {},
  own = {},
  references = [],
}: PageGeometry) => {
  const entries = (values: Readonly<Record<string, string | number>>) =>
    Object.entries(values)
      .map(([key, value]) => `/${key} ${value}`)
      .join(" ");
  return pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count 1 /Kids [3 0 R] ${entries(inherited)} >>`,
    `<< /Type /Page /Parent 2 0 R /Resources <<>> ${entries(own)} >>`,
    ...references,
  ]);
};

const buildGeometry = async (geometry: PageGeometry) =>
  await openSigningEditor(geometryBytes(geometry));

/** One page 600x800 whose CropBox sits at (10, 20), turned by `rotation`. */
const buildPage = (rotation: StampRotation) =>
  geometryBytes({
    own: {
      MediaBox: boxArray([0, 0, 620, 840]),
      CropBox: boxArray([10, 20, 610, 820]),
      Rotate: rotation,
    },
  });
describe("placing a stamp drawn on the displayed page", () => {
  const box = { x: 0, y: 0, width: 0.15, height: 0.1 };

  test.each([
    // Displayed top-left lands on a different CropBox corner per rotation.
    [0, [10, 740, 100, 820]],
    [90, [10, 20, 70, 140]],
    [180, [520, 20, 610, 100]],
    [270, [550, 700, 610, 820]],
  ] as const)("maps a box on a page turned by %d", async (rotation, rect) => {
    using pdf = await openSigningEditor(buildPage(rotation));
    const placed = placeStamp({ box, pageIndex: 0, pdf });

    expect(placed).toEqual({
      status: "placed",
      pageIndex: 0,
      rect: [...rect],
      rotation,
    });
  });

  test("honours the CropBox offset, not just the MediaBox", async () => {
    using pdf = await openSigningEditor(buildPage(0));
    const placed = placeStamp({
      box: { x: 0.5, y: 0.5, width: 0.2, height: 0.1 },
      pageIndex: 0,
      pdf,
    });

    expect(placed).toEqual({
      status: "placed",
      pageIndex: 0,
      rect: [310, 340, 430, 420],
      rotation: 0,
    });
  });

  test("reads the boxes and the turn a page inherits from its /Parent", async () => {
    using pdf = await buildGeometry({
      inherited: {
        CropBox: boxArray([10, 20, 610, 820]),
        MediaBox: boxArray([0, 0, 620, 840]),
        Rotate: 90,
      },
    });

    expect(placeStamp({ box, pageIndex: 0, pdf })).toEqual({
      status: "placed",
      pageIndex: 0,
      rect: [10, 20, 70, 140],
      rotation: 90,
    });
  });

  test("reads a box whose corners come in any order", async () => {
    using pdf = await buildGeometry({
      own: {
        CropBox: boxArray([610, 820, 10, 20]),
        MediaBox: boxArray([620, 840, 0, 0]),
      },
    });

    expect(placeStamp({ box, pageIndex: 0, pdf })).toMatchObject({
      status: "placed",
      rect: [10, 740, 100, 820],
    });
  });

  // ISO 32000-1 14.11.2 reduces a CropBox to its intersection with the
  // MediaBox. A disjoint or zero-area CropBox leaves no page to show, so the
  // viewer the box was drawn on shows the MediaBox, and the stamp follows it.
  test.each([
    ["outside the MediaBox", [1000, 1000, 1200, 1200]],
    ["of zero area", [10, 20, 10, 820]],
  ] as const)(
    "places on the MediaBox when the CropBox is %s",
    async (_, cropBox) => {
      using pdf = await buildGeometry({
        own: {
          CropBox: boxArray(cropBox),
          MediaBox: boxArray([0, 0, 620, 840]),
        },
      });

      expect(placeStamp({ box, pageIndex: 0, pdf })).toEqual({
        status: "placed",
        pageIndex: 0,
        rect: [0, 756, 93, 840],
        rotation: 0,
      });
    },
  );

  // pdf.js takes the nearest entry and only then checks it: a malformed box
  // on the page counts as no box (MediaBox, or US Letter), and a
  // non-numeric /Rotate as no turn, never as the /Parent's value.
  test.each([
    ["a malformed CropBox", { CropBox: "/Bogus" }],
    ["a five-number CropBox", { CropBox: boxArray([20, 40, 300, 400, 0]) }],
    ["a zero-area CropBox", { CropBox: boxArray([20, 40, 20, 400]) }],
    ["a CropBox naming a missing object", { CropBox: "9999 0 R" }],
  ] as const)("lets %s on the page hide the inherited one", async (_, own) => {
    using pdf = await buildGeometry({
      inherited: {
        CropBox: boxArray([10, 20, 610, 820]),
        MediaBox: boxArray([0, 0, 620, 840]),
      },
      own,
    });

    expect(placeStamp({ box, pageIndex: 0, pdf })).toMatchObject({
      status: "placed",
      rect: [0, 756, 93, 840],
    });
  });

  test("falls back to US Letter when the page's own MediaBox is malformed", async () => {
    using pdf = await buildGeometry({
      inherited: { MediaBox: boxArray([0, 0, 620, 840]) },
      own: { MediaBox: "/Bogus" },
    });

    expect(placeStamp({ box, pageIndex: 0, pdf })).toMatchObject({
      status: "placed",
      rect: [0, 712.8, 91.8, 792],
    });
  });

  test("lets a non-numeric /Rotate on the page hide the inherited turn", async () => {
    using pdf = await buildGeometry({
      inherited: { Rotate: 90 },
      own: {
        CropBox: boxArray([10, 20, 610, 820]),
        MediaBox: boxArray([0, 0, 620, 840]),
        Rotate: "/Bogus",
      },
    });

    expect(placeStamp({ box, pageIndex: 0, pdf })).toMatchObject({
      status: "placed",
      rect: [10, 740, 100, 820],
      rotation: 0,
    });
  });

  test("counts a /Rotate that is not a multiple of 90 as no turn", async () => {
    using pdf = await buildGeometry({
      own: {
        CropBox: boxArray([10, 20, 610, 820]),
        MediaBox: boxArray([0, 0, 620, 840]),
        Rotate: 45,
      },
    });

    expect(placeStamp({ box, pageIndex: 0, pdf })).toMatchObject({
      status: "placed",
      rect: [10, 740, 100, 820],
      rotation: 0,
    });
  });

  test("places a stamp on the part of the CropBox inside the MediaBox", async () => {
    using pdf = await buildGeometry({
      own: {
        CropBox: boxArray([-100, -100, 300, 400]),
        MediaBox: boxArray([0, 0, 620, 840]),
      },
    });
    const half = { x: 0, y: 0, width: 0.5, height: 0.25 };

    // The view is [0, 0, 300, 400]: half its width, a quarter of its height.
    expect(placeStamp({ box: half, pageIndex: 0, pdf })).toMatchObject({
      status: "placed",
      rect: [0, 300, 150, 400],
    });
  });

  test.each([
    [-90, 270, [550, 700, 610, 820]],
    [450, 90, [10, 20, 70, 140]],
  ] as const)(
    "reads a /Rotate of %d as a turn of %d",
    async (rotate, rotation, rect) => {
      using pdf = await buildGeometry({
        own: {
          CropBox: boxArray([10, 20, 610, 820]),
          MediaBox: boxArray([0, 0, 620, 840]),
          Rotate: rotate,
        },
      });

      expect(placeStamp({ box, pageIndex: 0, pdf })).toMatchObject({
        status: "placed",
        rect: [...rect],
        rotation,
      });
    },
  );

  test("reads box corners stored as indirect objects", async () => {
    using pdf = await buildGeometry({
      references: ["10", "20", "610", "820"],
      own: {
        CropBox: "[4 0 R 5 0 R 6 0 R 7 0 R]",
        MediaBox: boxArray([0, 0, 620, 840]),
      },
    });

    expect(placeStamp({ box, pageIndex: 0, pdf })).toMatchObject({
      status: "placed",
      rect: [10, 740, 100, 820],
    });
  });

  test("accepts a box drawn at exactly the size limits", async () => {
    using pdf = await openSigningEditor(buildPage(0));
    // Fractions of a 600x800 page that round-trip to a hair under 72x24.
    const placed = placeStamp({
      box: {
        x: 0.1,
        y: 0.1,
        width: (STAMP_SIZE_LIMITS.minWidth - 1e-9) / 600,
        height: (STAMP_SIZE_LIMITS.minHeight - 1e-9) / 800,
      },
      pageIndex: 0,
      pdf,
    });

    expect(placed.status).toBe("placed");
  });

  test("measures the size limits in physical points on a page with a UserUnit", async () => {
    // Each user unit is 10 points: a 600x800 page is 6000x8000 points, and
    // turned by 90 it displays 800 units wide and 600 high.
    using pdf = await buildGeometry({
      own: { MediaBox: boxArray([0, 0, 600, 800]), UserUnit: 10, Rotate: 90 },
    });
    const reason = (widthUnits: number, heightUnits: number) => {
      const placed = placeStamp({
        box: {
          x: 0.1,
          y: 0.1,
          width: widthUnits / 800,
          height: heightUnits / 600,
        },
        pageIndex: 0,
        pdf,
      });
      return placed.status === "rejected" ? placed.reason : placed.status;
    };

    // 72x24 units would be 720x240 points: far past the physical maximum.
    expect(reason(72, 24)).toBe("too_large");
    // 7.2x2.4 units is exactly the physical minimum of 72x24 points.
    expect(reason(7.2, 2.4)).toBe("placed");
    expect(reason(7, 2.4)).toBe("too_small");
  });

  test("refuses a box off the page, too small, too large or on a missing page", async () => {
    using pdf = await openSigningEditor(buildPage(0));
    const reason = (candidate: Parameters<typeof placeStamp>[0]) => {
      const placed = placeStamp(candidate);
      return placed.status === "rejected" ? placed.reason : null;
    };

    expect(
      reason({
        box: { x: 0.9, y: 0, width: 0.2, height: 0.1 },
        pageIndex: 0,
        pdf,
      }),
    ).toBe("off_page");
    expect(
      reason({
        box: { x: 0, y: 0, width: Number.NaN, height: 0.1 },
        pageIndex: 0,
        pdf,
      }),
    ).toBe("off_page");
    expect(
      reason({
        box: {
          x: 0,
          y: 0,
          width: (STAMP_SIZE_LIMITS.minWidth - 1) / 600,
          height: 0.1,
        },
        pageIndex: 0,
        pdf,
      }),
    ).toBe("too_small");
    expect(
      reason({
        box: { x: 0, y: 0, width: 0.9, height: 0.1 },
        pageIndex: 0,
        pdf,
      }),
    ).toBe("too_large");
    expect(reason({ box, pageIndex: 3, pdf })).toBe("page_not_found");
    expect(reason({ box, pageIndex: -1, pdf })).toBe("page_not_found");
  });
});

describe("the stamp's signing time", () => {
  test("is the recorded instant, in the signer's zone, with its offset", () => {
    expect(formatStampTime(SIGNING_TIME, "Europe/Prague")).toEqual({
      date: "2026.06.01",
      time: "14:00:00 +02'00'",
    });
    expect(formatStampTime(SIGNING_TIME, "Asia/Kolkata")).toEqual({
      date: "2026.06.01",
      time: "17:30:00 +05'30'",
    });
  });

  test("formats winter, negative, fractional and zero offsets", () => {
    const winter = new Date("2026-01-08T12:50:57Z");
    expect(formatStampTime(winter, "Europe/Prague")).toEqual({
      date: "2026.01.08",
      time: "13:50:57 +01'00'",
    });
    expect(formatStampTime(winter, "America/St_Johns")).toEqual({
      date: "2026.01.08",
      time: "09:20:57 -03'30'",
    });
    expect(formatStampTime(winter, "UTC")).toEqual({
      date: "2026.01.08",
      time: "12:50:57 +00'00'",
    });
  });
});

const stampOn = (
  rotation: StampRotation,
  rect: SignatureStamp["rect"],
): SignatureStamp => ({
  direction: "ltr",
  labels: {
    date: "Datum",
    location: "Místo",
    reason: "Důvod",
    signedBy: "Digitálně podepsal",
  },
  pageIndex: 0,
  rect,
  rotation,
  timeZone: "Europe/Prague",
});

const signWithStamp = async (
  rotation: StampRotation,
  signerName = "Jiří Čermák",
  {
    box = { x: 0.5, y: 0.8, width: 0.4, height: 0.1 },
    location = "Brno",
    reason = null,
  }: {
    box?: { x: number; y: number; width: number; height: number };
    location?: string | null;
    reason?: string | null;
  } = {},
) => {
  const basePdf = buildPage(rotation);
  using pdf = await openSigningEditor(basePdf);
  const placed = placeStamp({
    box,
    pageIndex: 0,
    pdf,
  });
  if (placed.status !== "placed") {
    throw new Error("fixture stamp did not place");
  }
  const signer = await createTestCertificate({
    keyPool,
    commonName: signerName,
  });
  const invocation = {
    basePdf,
    certificate: signer.der,
    certificateChain: [],
    keyType: "RSA" as const,
    location,
    placeholderSize: signaturePlaceholderSize({
      certificate: signer.der,
      certificateChain: [],
      timestamped: false,
    }),
    reason,
    reserveTimestamp: false,
    signatureAlgorithm: "RSASSA-PKCS1-v1_5" as const,
    signingTime: SIGNING_TIME,
    stamp: stampOn(rotation, placed.rect),
  };
  const first = await settled(captureSigningDigest(invocation));
  const second = await settled(captureSigningDigest(invocation));
  const key = crypto.createPrivateKey({
    key: Buffer.from(await crypto.subtle.exportKey("pkcs8", signer.privateKey)),
    format: "der",
    type: "pkcs8",
  });
  const signature = crypto.privateEncrypt(
    { key, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.concat([
      SHA256_DIGEST_INFO_PREFIX,
      Buffer.from(first.digestHex, "hex"),
    ]),
  );
  // Phase 2 rebuilds the stamp from the same inputs; the signer below only
  // returns the signature when Darkline asks for exactly phase 1's digest.
  const applied = await settled(
    applySignature({
      ...invocation,
      permit: grantThirdPartyOutboundPermit(),
      certificateChainComplete: true,
      expectedDigestHex: first.digestHex,
      signature: new Uint8Array(signature),
      timestampAuthorities: [],
      timestampTrust: { anchors: [], pinnedUnits: new Set() },
    }),
  );
  return { applied, first, placed, second };
};

/** A ToUnicode CMap's `bfchar` entries: CID to text. */
const parseToUnicode = (cmap: string) => {
  const utf16 = (hex: string) =>
    new TextDecoder("utf-16be").decode(Buffer.from(hex, "hex"));
  const unicode = new Map<number, string>();
  for (const [, body] of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/gu)) {
    for (const [, cid, value] of (body ?? "").matchAll(
      /<([\da-f]+)>\s*<([\da-f]*)>/giu,
    )) {
      unicode.set(Number.parseInt(cid ?? "", 16), utf16(value ?? ""));
    }
  }
  return unicode;
};

// These fixtures have one page (object 3), one widget and generation-zero
// objects. Inspect the emitted references independently of the stamp writer.
const readStamp = (bytes: Uint8Array) => {
  const objects = new Map<number, string>();
  for (const match of Buffer.from(bytes)
    .toString("latin1")
    .matchAll(/^(\d+) 0 obj\s*([\s\S]*?)\s*endobj/gmu)) {
    if (match[2]) {
      objects.set(Number(match[1]), match[2]);
    }
  }
  const object = (id: number) => {
    const value = objects.get(id);
    if (!value) {
      throw new TypeError(`Missing stamp object ${id}`);
    }
    return value;
  };
  const streamText = (value: string) => {
    const start = /\bstream\r?\n/u.exec(value);
    const length = Number(/\/Length\s+(\d+)/u.exec(value)?.[1]);
    if (!start || !Number.isInteger(length)) {
      throw new TypeError("Expected stamp stream");
    }
    const offset = start.index + start[0].length;
    const data = Buffer.from(value.slice(offset, offset + length), "latin1");
    return (
      /\/FlateDecode/u.test(value.slice(0, offset)) ? inflateSync(data) : data
    ).toString("utf-8");
  };
  const page = object(3);
  const widget = object(Number(/\/Annots\s*\[\s*(\d+) 0 R/u.exec(page)?.[1]));
  expect(widget).toMatch(/\/FT\s*\/Sig\b/u);
  const appearanceId = Number(/\/AP\s*<<\s*\/N\s+(\d+) 0 R/u.exec(widget)?.[1]);
  const appearance = object(appearanceId);
  const fonts = new Map<string, string>();
  for (const [, name, id] of appearance.matchAll(/\/(F\d+)\s+(\d+) 0 R/gu)) {
    if (name) {
      fonts.set(name, object(Number(id)));
    }
  }
  const numbers = (entry: string | undefined) =>
    entry?.trim().split(/\s+/u).map(Number) ?? [];
  return {
    appearance,
    appearanceId,
    object,
    objects,
    fonts,
    streamText,
    content: streamText(appearance),
    rect: numbers(/\/Rect\s*\[([^\]]+)\]/u.exec(widget)?.[1]),
    bbox: numbers(/\/BBox\s*\[([^\]]+)\]/u.exec(appearance)?.[1]),
    matrix: numbers(/\/Matrix\s*\[([^\]]+)\]/u.exec(appearance)?.[1]),
  };
};

/**
 * The appearance's text, row by row, the way an extractor that honours
 * /ActualText reads it: glyphs through their font's ToUnicode map, and a
 * marked span's /ActualText in place of the glyphs inside it. Glyphs come
 * in drawing order, so a left-to-right row reads in logical order.
 */
const readStampRows = (bytes: Uint8Array) => {
  const { fonts, object, streamText, content } = readStamp(bytes);
  const toUnicode = new Map<string, Map<number, string>>();
  for (const [name, font] of fonts) {
    const cmap = object(Number(/\/ToUnicode\s+(\d+) 0 R/u.exec(font)?.[1]));
    toUnicode.set(name, parseToUnicode(streamText(cmap)));
  }
  // Each column is drawn top to bottom, the name first: a baseline above the
  // one before starts the details column.
  let column = 0;
  let baseline = Number.POSITIVE_INFINITY;
  const rows = new Map<string, string>();
  let font = "";
  let row = "";
  let actualText: string | null = null;
  for (const line of content.split("\n")) {
    const fontMatch = /^\/(\w+) [\d.]+ Tf$/u.exec(line);
    const matrix = /^1 0 0 1 ([\d.-]+) ([\d.-]+) Tm$/u.exec(line);
    const span = /^\/Span << \/ActualText <FEFF([\dA-F]*)> >> BDC$/u.exec(line);
    if (fontMatch) {
      font = fontMatch[1] ?? "";
    } else if (matrix) {
      const y = Number(matrix[2]);
      if (y > baseline) {
        column += 1;
      }
      baseline = y;
      row = `${String(column)}:${String(y)}`;
    } else if (span) {
      actualText = new TextDecoder("utf-16be").decode(
        Buffer.from(span[1] ?? "", "hex"),
      );
    } else if (line === "EMC") {
      rows.set(row, (rows.get(row) ?? "") + (actualText ?? ""));
      actualText = null;
    } else if (line.endsWith("TJ") && actualText === null) {
      const unicode = toUnicode.get(font);
      const glyphs = [...line.matchAll(/<([\dA-F]{4})>/gu)].map(
        ([, cid]) => unicode?.get(Number.parseInt(cid ?? "", 16)) ?? "\uFFFD",
      );
      rows.set(row, (rows.get(row) ?? "") + glyphs.join(""));
    }
  }
  return [...rows.values()];
};

/** Invisible characters an extractor may emit between glyphs. */
const withoutInvisibles = (text: string) =>
  text.replaceAll(/\p{Default_Ignorable_Code_Point}/gu, "");

/** Let Darkline extract the visible stamp as ordinary page content. */
const stampWords = async (bytes: Uint8Array) => {
  const { appearanceId, objects, rect, bbox, matrix } = readStamp(bytes);
  // Draw the appearance where a viewer does, its transformed BBox moved onto
  // the widget Rect (ISO 32000-1, 12.5.5). At the page origin part of it
  // would sit outside the CropBox, outside the visible area.
  const [a = 1, b = 0, c = 0, d = 1] = matrix;
  const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = bbox;
  const corners = (
    [
      [x1, y1],
      [x1, y2],
      [x2, y1],
      [x2, y2],
    ] as const
  ).map(([x, y]) => ({ x: a * x + c * y, y: b * x + d * y }));
  const shiftX =
    Math.min(rect.at(0) ?? 0, rect.at(2) ?? 0) -
    Math.min(...corners.map(({ x }) => x));
  const shiftY =
    Math.min(rect.at(1) ?? 0, rect.at(3) ?? 0) -
    Math.min(...corners.map(({ y }) => y));
  const visible = Array.from(
    { length: Math.max(...objects.keys()) },
    (_, i) => objects.get(i + 1) ?? "null",
  );
  const commands = visible.push(
    pdfStream(
      `q 1 0 0 1 ${shiftX.toFixed(3)} ${shiftY.toFixed(3)} cm /Stamp Do Q`,
    ),
  );
  visible[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  visible[2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 620 840] /CropBox [10 20 610 820] /Resources << /XObject << /Stamp ${appearanceId} 0 R >> >> /Contents ${commands} 0 R >>`;
  const document = (await openDarklineDocument(pdfObjects(visible))).unwrap();
  let text: string;
  try {
    text = document.text(0).unwrap();
  } finally {
    document.close();
  }
  return new Set(
    withoutInvisibles(text)
      .split(/\s+/u)
      // A reader may move a colon to the other side of a word in a line it reads
      // as right to left; the word itself is what has to survive.
      .map((word) => word.replaceAll(/\p{P}/gu, ""))
      .filter((word) => word !== ""),
  );
};

describe("signing with a visible stamp", () => {
  test("both phases prepare byte-identical input", async () => {
    const { first, second } = await signWithStamp(0);

    expect(second.digestHex).toBe(first.digestHex);
  });

  test("both phases prepare byte-identical input for shaped scripts", async () => {
    // Phase 2 only returns a signature over phase 1's digest, so signing at
    // all proves the two stamps, fonts and subsets were the same bytes.
    const { applied, first, second } = await signWithStamp(0, "محمد عبد الله", {
      box: { x: 0.1, y: 0.1, width: 400 / 600, height: 120 / 800 },
      location: "東京 서울 กรุงเทพ",
      reason: "अनुबंध דוד כהן",
    });

    expect(second.digestHex).toBe(first.digestHex);
    const integrity = await readSignatureIntegrity(applied.bytes);
    expect(integrity.every(({ digestMatches }) => digestMatches)).toBe(true);
  });

  test.each([0, 90, 270] as const)(
    "lands the stamp where it was placed on a page turned by %d",
    async (rotation) => {
      const { applied, placed } = await signWithStamp(rotation);
      const { rect } = readStamp(applied.bytes);
      expect(rect).toEqual([...placed.rect]);
    },
  );

  test("refuses, before any digest, a name in a script it cannot shape or draw", async () => {
    for (const name of ["முருகன்", "\u{13000}"]) {
      const refused = await signWithStamp(0, name).catch(
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(PdfSigningStampError);
      expect(PdfSigningStampError.is(refused) && refused.reason).toBe(
        "unrenderable",
      );
    }
  });

  test.each([0, 90, 180, 270] as const)(
    "draws the rule and the mark before the text on a page turned by %d",
    async (rotation) => {
      const { applied } = await signWithStamp(rotation);
      const { appearance, content, bbox } = readStamp(applied.bytes);
      const operators = content.split("\n");
      const text = operators.indexOf("BT");
      const before = operators.slice(0, text);

      // The rule: a round-capped 1.5 pt stroke in the brand blue.
      expect(before.slice(0, 4)).toEqual([
        "q",
        pdfStrokeColor(STAMP_BRAND_BLUE),
        "1.500 w",
        "1 J",
      ]);
      expect(operators.filter((line) => line === "S")).toHaveLength(1);
      expect(before).toContain("S");
      // The mark: both of its paths filled in the brand blue, before BT.
      const fill = before.indexOf(pdfFillColor(STAMP_BRAND_BLUE));
      expect(fill).toBeGreaterThan(before.indexOf("S"));
      expect(before.slice(fill).filter((line) => line === "f")).toHaveLength(2);
      expect(before.at(-1)).toBe("Q");
      expect(
        operators.slice(text).some((line) => /(?:^|\s)f\*?$/u.test(line)),
      ).toBe(false);
      // Opaque, so no transparency group or soft mask is involved; and no
      // other colour than the brand blue, the name and the details grey.
      expect(appearance).not.toMatch(/\/(?:ExtGState|Group)\b/u);
      expect(
        new Set(operators.filter((line) => / (?:rg|RG)$/u.test(line))),
      ).toEqual(
        new Set([
          pdfStrokeColor(STAMP_BRAND_BLUE),
          pdfFillColor(STAMP_BRAND_BLUE),
          pdfFillColor(STAMP_NAME_COLOR),
          pdfFillColor(STAMP_DETAIL_COLOR),
        ]),
      );

      // In appearance space, the same for every rotation: one cap height
      // tall on the baseline of the first details row, just before its text.
      const placement = /^([\d.]+) 0 0 \1 ([\d.]+) ([\d.]+) cm$/u.exec(
        operators.at(fill + 1) ?? "",
      );
      expect(placement).not.toBeNull();
      const [scale = 0, left = 0, bottom = 0] = (placement ?? [])
        .slice(1)
        .map(Number);
      const right = left + STELLA_MARK_WIDTH * scale;
      let size = 0;
      const rows: { x: number; y: number; size: number }[] = [];
      for (const line of operators.slice(text)) {
        const font = /^\/\w+ ([\d.]+) Tf$/u.exec(line);
        const matrix = /^1 0 0 1 ([\d.-]+) ([\d.-]+) Tm$/u.exec(line);
        if (font) {
          size = Number(font[1]);
        } else if (matrix) {
          rows.push({ x: Number(matrix[1]), y: Number(matrix[2]), size });
        }
      }
      const lead = rows.find(
        ({ x, y }) => Math.abs(y - bottom) < 0.002 && x > left,
      );
      expect(lead).toBeDefined();
      // The scale is written to three decimals, a few hundredths of a point.
      expect((lead?.x ?? 0) - right).toBeCloseTo(0.4 * (lead?.size ?? 0), 1);
      expect(STELLA_MARK_HEIGHT * scale).toBeLessThan(lead?.size ?? 0);
      expect(STELLA_MARK_HEIGHT * scale).toBeGreaterThan(
        0.6 * (lead?.size ?? 0),
      );
      expect(right).toBeLessThanOrEqual(bbox.at(2) ?? 0);
      expect(bottom + STELLA_MARK_HEIGHT * scale).toBeLessThanOrEqual(
        bbox.at(3) ?? 0,
      );
    },
  );

  test("wraps the longest accepted text inside the largest box", async () => {
    // A 64-character name (the X.520 upper bound) and a reason and location
    // at the handoff's 256-character cap, in a 400 x 200 pt box.
    const name =
      "Maximilián Křižovnický-Dvořáková von Hohenzollern-Sigmaringen Jr";
    const reason = "Schváleno ".repeat(26).slice(0, 256);
    const location = "Nábřeží ".repeat(33).slice(0, 256);
    const { applied } = await signWithStamp(0, name, {
      box: { x: 0.1, y: 0.1, width: 400 / 600, height: 200 / 800 },
      location,
      reason,
    });
    const { content } = readStamp(applied.bytes);
    const text = withoutInvisibles(readStampRows(applied.bytes).join(" "));

    // Every word is there, wrapped over rows, none clipped away.
    expect(text.replaceAll(/\s+/gu, " ")).toContain(name);
    expect(text.replaceAll(/\s+/gu, "")).toContain(
      reason.replaceAll(/\s+/gu, ""),
    );

    const fontSize = Number(/\/F1 ([\d.]+) Tf/u.exec(content)?.[1]);
    expect(fontSize).toBeGreaterThanOrEqual(6);
  });

  test("refuses, before any digest, text that will not fit its box readably", async () => {
    const refused = await signWithStamp(0, "Jiří Čermák", {
      box: { x: 0.1, y: 0.1, width: 72 / 600, height: 24 / 800 },
      reason: "Schváleno ".repeat(20),
    }).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(PdfSigningStampError);
    expect(PdfSigningStampError.is(refused) && refused.reason).toBe("overflow");
  });

  test("refuses an unbreakable name before signing when it cannot fit readably", async () => {
    const refused = await signWithStamp(0, "W".repeat(64)).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(PdfSigningStampError);
    expect(PdfSigningStampError.is(refused) && refused.reason).toBe("overflow");
  });

  test("the signature still covers every byte it signed", async () => {
    const { applied } = await signWithStamp(90);

    const integrity = await readSignatureIntegrity(applied.bytes);
    expect(integrity.length).toBe(1);
    expect(integrity.every(({ digestMatches }) => digestMatches)).toBe(true);
  });

  test("the stamp's text is the signer's name in an embedded Unicode font", async () => {
    const { applied } = await signWithStamp(0);
    const { content, fonts, object } = readStamp(applied.bytes);
    const font = fonts.get("F1") ?? "";
    expect(font).toMatch(/\/Subtype\s*\/Type0\b/u);
    const descendant = object(
      Number(/\/DescendantFonts\s*\[\s*(\d+) 0 R/u.exec(font)?.[1]),
    );
    const descriptor = object(
      Number(/\/FontDescriptor\s+(\d+) 0 R/u.exec(descendant)?.[1]),
    );
    expect(descriptor).toMatch(/\/FontFile2\s+\d+ 0 R/u);

    const rows = readStampRows(applied.bytes).map(withoutInvisibles);
    const operators = content.split("\n");
    // No border, background or image: the one stroke is the rule, and the
    // only fills are the mark, both before the text.
    expect(operators.filter((line) => line === "S")).toHaveLength(1);
    expect(operators.some((line) => /(?:re|Do)$/u.test(line))).toBe(false);
    // The name is set in DejaVu Sans Bold, both in its own column and in
    // the details.
    const baseFontOf = (resource: string) =>
      /\/BaseFont\s*\/([^\s/<>]+)/u.exec(fonts.get(resource) ?? "")?.[1];
    const resourceOfRow: string[] = [];
    let resource = "";
    for (const line of operators) {
      const tf = /^\/(\w+) [\d.]+ Tf$/u.exec(line);
      if (tf) {
        resource = tf[1] ?? "";
      } else if (line.endsWith(" Tm")) {
        resourceOfRow.push(resource);
      }
    }
    const [jiri, cermak, label] = resourceOfRow.map(baseFontOf);
    expect(jiri).toMatch(/^[A-Z]{6}\+DejaVuSans-Bold$/u);
    expect(cermak).toBe(jiri);
    expect(label).toMatch(/^[A-Z]{6}\+DejaVuSans$/u);
    expect(resourceOfRow.slice(3).map(baseFontOf)).toContain(jiri);
    expect(rows).toEqual([
      "Jiří",
      "Čermák",
      "Digitálně podepsal",
      "Jiří Čermák",
      "Datum: 2026.06.01",
      "14:00:00 +02'00'",
      "Místo: Brno",
    ]);
  });

  test("reads back every script exactly where /ActualText is honoured", async () => {
    const { applied } = await signWithStamp(0, "Jiří Čermák", {
      box: { x: 0.1, y: 0.1, width: 400 / 600, height: 120 / 800 },
      location: "नई दिल्ली · กรุงเทพ · 東京 · 서울",
      reason: "Приложение Ελληνικά",
    });

    const rows = readStampRows(applied.bytes).map(withoutInvisibles);
    expect(rows).toEqual([
      "Jiří",
      "Čermák",
      "Digitálně podepsal",
      "Jiří Čermák",
      "Datum: 2026.06.01",
      "14:00:00 +02'00'",
      "Důvod: Приложение Ελληνικά",
      "Místo: नई दिल्ली · กรุงเทพ · 東京 · 서울",
    ]);
  });

  test("a browser's text layer finds every right-to-left word whole", async () => {
    const { applied } = await signWithStamp(0, "محمد عبد الله", {
      box: { x: 0.1, y: 0.1, width: 400 / 600, height: 120 / 800 },
      location: "תל אביב",
      reason: "דוד כהן 2026",
    });

    const words = await stampWords(applied.bytes);
    for (const word of [
      "محمد",
      "عبد",
      "الله",
      "דוד",
      "כהן",
      "2026",
      "תל",
      "אביב",
      "Digitálně",
      "podepsal",
      "Místo",
    ]) {
      expect(words).toContain(word);
    }
  });
});
