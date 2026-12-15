import {
  PdfArray,
  PdfDict,
  PdfName,
  PdfNumber,
  PdfRef,
  PdfStream,
} from "@libpdf/core";
/**
 * The visible part of a signature: a stamp on one page that names the
 * signer and the signing time.
 *
 * Placement arrives from the browser in fractions of the page as displayed
 * (after /Rotate, inside the CropBox) and is converted here to a rectangle
 * in PDF user space, so what the user drew is where the stamp lands on any
 * page geometry.
 *
 * The stamp is part of what gets signed: its field, widget, appearance and
 * font are written in the same revision as the signature. Both signing
 * phases therefore build it from the same persisted inputs (placement,
 * labels, time zone, the certificate's name, the signing time) and must
 * produce identical bytes, which is why nothing here reads the clock or
 * draws randomness.
 */
import type { PDF, PDFPage } from "@libpdf/core";
import { panic, Result, TaggedError } from "better-result";
import * as pkijs from "pkijs";

import { declareFingerprintFields } from "@stll/errors";
import { Temporal } from "@stll/time";

import type { PdfSigningStamp, PdfSigningStampRotation } from "@/api/db/schema";
import { pdfStrokeColor } from "@/api/lib/files/pdf-color";
import { STAMP_BRAND_BLUE } from "@/api/lib/files/pdf-signing/stamp-colors";
import {
  boldStampFonts,
  type StampFonts,
} from "@/api/lib/files/pdf-signing/stamp-font";
import {
  drawStampRows,
  pdfNumber,
} from "@/api/lib/files/pdf-signing/stamp-glyphs";
import {
  FIRST_STRONG_ISOLATE,
  layoutStampColumns,
  layoutStampRow,
  LEFT_TO_RIGHT_ISOLATE,
  POP_DIRECTIONAL_ISOLATE,
  type StampDetailLine,
  type StampWeight,
} from "@/api/lib/files/pdf-signing/stamp-layout";
import {
  drawStampMark,
  STELLA_MARK_ASPECT,
} from "@/api/lib/files/pdf-signing/stamp-mark";
import {
  stampTextCheck,
  stampValue,
} from "@/api/lib/files/pdf-signing/stamp-text";

/** The stamp cannot be put on the document it was placed for. */
export class PdfSigningStampError extends TaggedError("PdfSigningStampError")<{
  message: string;
  /** `unrenderable`: text it cannot draw; `overflow`: text that does not fit. */
  reason: "unrenderable" | "overflow" | "placement";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

/** Names the stamp's signature field gets, numbered past existing ones. */
const STAMP_FIELD_PREFIX = "StellaSignature";

/** Stamp size bounds in points: legible, and never a page-covering box. */
export const STAMP_SIZE_LIMITS = {
  maxHeight: 200,
  maxWidth: 400,
  minHeight: 24,
  minWidth: 72,
} as const;

/** Fractions may be off by rounding in the browser. */
const FRACTION_TOLERANCE = 1e-6;
/** The same rounding, in points. */
const SIZE_TOLERANCE = 1e-3;

/** /F Print: the stamp prints with the page. */
const ANNOTATION_FLAG_PRINT = 4;
const COMMON_NAME_OID = "2.5.4.3";

export type StampRotation = PdfSigningStampRotation;

/** What a session stores for a visible stamp. */
export type SignatureStamp = PdfSigningStamp;

/** A box in fractions of the displayed page, top-left origin. */
export type ViewerBox = {
  height: number;
  width: number;
  x: number;
  y: number;
};

export type StampPlacementRejection =
  "page_not_found" | "off_page" | "too_small" | "too_large";

export type StampPlacement =
  | {
      status: "placed";
      pageIndex: number;
      rect: SignatureStamp["rect"];
      rotation: StampRotation;
    }
  | { status: "rejected"; reason: StampPlacementRejection };

/**
 * The page as displayed: its CropBox and its /Rotate, both read the way the
 * browser's viewer (pdf.js) reads them, since the placement fractions come
 * from that view. LibPDF (with this repository's patch) takes the nearest
 * entry up the /Parent chain (ISO 32000-1 7.7.3.4) and normalises box
 * corners; a malformed or zero-area box, or a non-numeric /Rotate, counts as
 * none rather than letting an ancestor's value show through, as in pdf.js. A CropBox is reduced to its intersection with the MediaBox
 * (ISO 32000-1 14.11.2); when the two do not overlap that intersection is
 * empty and defines no page to show, so viewers show the MediaBox instead,
 * and a stamp is placed on the MediaBox too rather than on an empty page no
 * box could fit. A /Rotate that is not a multiple of 90 counts as none.
 */
const displayedPage = (page: PDFPage) => ({
  box: page.getCropBox(),
  rotation: page.rotation,
});

/**
 * How many points one unit of this page's user space is (/UserUnit, PDF
 * 1.6; 1 when absent or unusable). Size limits and font sizes are physical,
 * so they are divided by it before comparing with user-space lengths.
 */
const pageUserUnit = (page: PdfDict): number => {
  const value = page.get("UserUnit");
  return value instanceof PdfNumber &&
    Number.isFinite(value.value) &&
    value.value > 0
    ? value.value
    : 1;
};

const isFraction = (value: number) =>
  Number.isFinite(value) &&
  value >= -FRACTION_TOLERANCE &&
  value <= 1 + FRACTION_TOLERANCE;

/**
 * Where a box drawn on the displayed page lies in user space.
 *
 * `(u, v)` are displayed coordinates (right, down) from the displayed
 * top-left; each /Rotate maps them onto the CropBox differently.
 */
const toUserSpace = (
  crop: { height: number; width: number; x: number; y: number },
  rotation: StampRotation,
  u: number,
  v: number,
): [number, number] => {
  const left = crop.x;
  const bottom = crop.y;
  const right = crop.x + crop.width;
  const top = crop.y + crop.height;
  switch (rotation) {
    case 0: {
      return [left + u, top - v];
    }
    case 90: {
      return [left + v, bottom + u];
    }
    case 180: {
      return [right - u, bottom + v];
    }
    case 270: {
      return [right - v, top - u];
    }
    default: {
      rotation satisfies never;
      return panic(`Unhandled rotation: ${String(rotation)}`);
    }
  }
};

export const placeStamp = ({
  box,
  pageIndex,
  pdf,
}: {
  box: ViewerBox;
  pageIndex: number;
  pdf: PDF;
}): StampPlacement => {
  const page = Number.isInteger(pageIndex)
    ? pdf.getPages().at(pageIndex)
    : undefined;
  if (page === undefined || pageIndex < 0) {
    return { status: "rejected", reason: "page_not_found" };
  }
  if (
    ![box.x, box.y, box.width, box.height].every(isFraction) ||
    box.width <= 0 ||
    box.height <= 0 ||
    box.x + box.width > 1 + FRACTION_TOLERANCE ||
    box.y + box.height > 1 + FRACTION_TOLERANCE
  ) {
    return { status: "rejected", reason: "off_page" };
  }

  const { box: crop, rotation } = displayedPage(page);
  const turned = rotation === 90 || rotation === 270;
  const displayedWidth = turned ? crop.height : crop.width;
  const displayedHeight = turned ? crop.width : crop.height;
  const width = box.width * displayedWidth;
  const height = box.height * displayedHeight;
  const userUnit = pageUserUnit(page.dict);
  const physicalWidth = width * userUnit;
  const physicalHeight = height * userUnit;
  // A box drawn at exactly a limit comes back a hair off it after the
  // browser's fraction round trip.
  if (
    physicalWidth < STAMP_SIZE_LIMITS.minWidth - SIZE_TOLERANCE ||
    physicalHeight < STAMP_SIZE_LIMITS.minHeight - SIZE_TOLERANCE
  ) {
    return { status: "rejected", reason: "too_small" };
  }
  if (
    physicalWidth > STAMP_SIZE_LIMITS.maxWidth + SIZE_TOLERANCE ||
    physicalHeight > STAMP_SIZE_LIMITS.maxHeight + SIZE_TOLERANCE
  ) {
    return { status: "rejected", reason: "too_large" };
  }

  const u = box.x * displayedWidth;
  const v = box.y * displayedHeight;
  const [x1, y1] = toUserSpace(crop, rotation, u, v);
  const [x2, y2] = toUserSpace(crop, rotation, u + width, v + height);
  return {
    status: "placed",
    pageIndex,
    rect: [
      Math.min(x1, x2),
      Math.min(y1, y2),
      Math.max(x1, x2),
      Math.max(y1, y2),
    ],
    rotation,
  };
};

/** The certificate's subject common name, the name the stamp shows. */
export const certificateSubjectName = (certificate: Uint8Array): string =>
  Result.try(() => {
    const parsed = pkijs.Certificate.fromBER(new Uint8Array(certificate));
    const value = parsed.subject.typesAndValues.find(
      ({ type }) => type === COMMON_NAME_OID,
    )?.value.valueBlock.value;
    return typeof value === "string" ? value.trim() : "";
  }).unwrapOr("");

const pad = (value: number, length = 2) => String(value).padStart(length, "0");

/**
 * The signing time as the stamp shows it: numeric, in the signer's time
 * zone, with the offset, so it reads the same in every language and states
 * exactly the instant the signature records.
 */
export const formatStampTime = (signingTime: Date, timeZone: string) => {
  const zoned = Temporal.Instant.fromEpochMilliseconds(
    signingTime.getTime(),
  ).toZonedDateTimeISO(timeZone);
  return {
    date: `${pad(zoned.year, 4)}.${pad(zoned.month)}.${pad(zoned.day)}`,
    time: `${pad(zoned.hour)}:${pad(zoned.minute)}:${pad(zoned.second)} ${zoned.offset.replace(":", "'")}'`,
  };
};

/** An inserted value, set apart so its direction cannot leak into the label's. */
const isolated = (value: string) =>
  `${FIRST_STRONG_ISOLATE}${stampValue(value)}${POP_DIRECTIONAL_ISOLATE}`;

/**
 * The stamp's lines, in logical order. Each inserted value is a bidi
 * isolate: an Arabic name after an English label stays one unit instead of
 * pulling the text after it into its own direction, and the numeric time
 * always reads left to right, whatever the labels' language.
 */
export const stampLines = ({
  location,
  reason,
  signerName,
  signingTime,
  stamp,
}: {
  location: string | null;
  reason: string | null;
  signerName: string;
  signingTime: Date;
  stamp: SignatureStamp;
}) => {
  const { date, time } = formatStampTime(signingTime, stamp.timeZone);
  return {
    name: stampValue(signerName),
    details: [
      stamp.labels.signedBy,
      ...(signerName === "" ? [] : [isolated(signerName)]),
      `${stamp.labels.date}: ${LEFT_TO_RIGHT_ISOLATE}${date}${POP_DIRECTIONAL_ISOLATE}`,
      `${LEFT_TO_RIGHT_ISOLATE}${time}${POP_DIRECTIONAL_ISOLATE}`,
      ...(reason === null
        ? []
        : [`${stamp.labels.reason}: ${isolated(reason)}`]),
      ...(location === null
        ? []
        : [`${stamp.labels.location}: ${isolated(location)}`]),
    ].map((text, index): StampDetailLine => ({
      text,
      signer: signerName !== "" && index === 1,
    })),
  };
};

const nextFieldName = (pdf: PDF) => {
  const taken = new Set(pdf.getForm()?.getFieldNames());
  let index = 1;
  while (taken.has(`${STAMP_FIELD_PREFIX}${index}`)) {
    index += 1;
  }
  return `${STAMP_FIELD_PREFIX}${index}`;
};

/**
 * A vertical rule in the brand blue with round caps. The path is inset by
 * half the stroke at each end, so its caps end at `top` and `bottom`.
 */
const drawStampRule = ({
  bottom,
  top,
  width,
  x,
}: {
  bottom: number;
  top: number;
  width: number;
  x: number;
}) => {
  const middle = (top + bottom) / 2;
  const upper = Math.max(middle, top - width / 2);
  const lower = Math.min(middle, bottom + width / 2);
  return [
    "q",
    pdfStrokeColor(STAMP_BRAND_BLUE),
    `${pdfNumber(width)} w`,
    "1 J",
    `${pdfNumber(x)} ${pdfNumber(upper)} m`,
    `${pdfNumber(x)} ${pdfNumber(lower)} l`,
    "S",
    "Q",
  ];
};

/** Counter-rotates the appearance so the stamp reads upright on screen. */
const APPEARANCE_MATRIX = {
  0: [1, 0, 0, 1],
  90: [0, 1, -1, 0],
  180: [-1, 0, 0, -1],
  270: [0, -1, 1, 0],
} as const satisfies Record<StampRotation, readonly number[]>;

/**
 * Add the stamp's signature field, widget and appearance to `pdf`, and
 * return the field name to sign into. Must run before `pdf.sign`, in both
 * phases, with the same inputs.
 */
export const addSignatureStamp = ({
  fonts,
  lines,
  pdf,
  stamp,
}: {
  /** See `stamp-font.ts`. */
  fonts: StampFonts;
  lines: ReturnType<typeof stampLines>;
  pdf: PDF;
  stamp: SignatureStamp;
}): Result<string, PdfSigningStampError> => {
  const page = pdf.getPages().at(stamp.pageIndex);
  if (page === undefined) {
    return Result.err(
      new PdfSigningStampError({
        message: "The stamp's page is not in this document.",
        reason: "placement",
      }),
    );
  }
  const [x1, y1, x2, y2] = stamp.rect;
  const turned = stamp.rotation === 90 || stamp.rotation === 270;
  const width = turned ? y2 - y1 : x2 - x1;
  const height = turned ? x2 - x1 : y2 - y1;

  // Never draw a blank glyph or an unshaped script: see `stamp-text.ts`.
  const check = stampTextCheck(fonts);
  if (
    ![lines.name, ...lines.details.map(({ text }) => text)].every((line) =>
      check.canDraw(line),
    )
  ) {
    return Result.err(
      new PdfSigningStampError({
        message:
          "The stamp's text cannot be shown in a visible stamp. Sign invisibly instead.",
        reason: "unrenderable",
      }),
    );
  }
  const laidOut = new Map<string, ReturnType<typeof layoutStampRow>>();
  const bold = boldStampFonts(fonts);
  const layoutRow = (text: string, weight: StampWeight) => {
    const key = `${weight}:${text}`;
    let row = laidOut.get(key);
    if (row === undefined) {
      row = layoutStampRow({
        direction: stamp.direction,
        fonts: weight === "bold" ? bold : fonts,
        text,
      });
      laidOut.set(key, row);
    }
    return row;
  };
  const layout = layoutStampColumns({
    direction: stamp.direction,
    height,
    lines,
    mark: { aspect: STELLA_MARK_ASPECT },
    unit: 1 / pageUserUnit(page.dict),
    layoutRow,
    width,
  });
  if (layout === null) {
    return Result.err(
      new PdfSigningStampError({
        message:
          "The stamp's text does not fit its box at a readable size. Draw a larger box, shorten the text or sign invisibly.",
        reason: "overflow",
      }),
    );
  }
  const text = drawStampRows({ pdf, rows: layout.rows });
  const operators = [
    ...(layout.rule === null ? [] : drawStampRule(layout.rule)),
    ...(layout.mark === null ? [] : drawStampMark(layout.mark)),
    "BT",
    ...text.operators,
    "ET",
  ];

  const appearance = pdf.context.registry.register(
    new PdfStream(
      PdfDict.of({
        Type: PdfName.of("XObject"),
        Subtype: PdfName.of("Form"),
        BBox: new PdfArray([0, 0, width, height].map((v) => PdfNumber.of(v))),
        Matrix: new PdfArray(
          [...APPEARANCE_MATRIX[stamp.rotation], 0, 0].map((v) =>
            PdfNumber.of(v),
          ),
        ),
        Resources: PdfDict.of({ Font: text.fonts }),
      }),
      new TextEncoder().encode(operators.join("\n")),
    ),
  );

  const fieldName = nextFieldName(pdf);
  const form = pdf.getOrCreateForm();
  const widget = form.createSignatureField(fieldName).getDict();
  const acroFormFields = pdf
    .getCatalog()
    .getDict("AcroForm", (ref) => pdf.getObject(ref))
    ?.getArray("Fields");
  const widgetRef = acroFormFields?.at(-1);
  if (!(widgetRef instanceof PdfRef) || pdf.getObject(widgetRef) !== widget) {
    return Result.err(
      new PdfSigningStampError({
        message: "The stamp's field could not be located.",
        reason: "placement",
      }),
    );
  }

  widget.set("Rect", new PdfArray(stamp.rect.map((v) => PdfNumber.of(v))));
  widget.set("P", page.ref);
  widget.set("F", PdfNumber.of(ANNOTATION_FLAG_PRINT));
  widget.set("AP", PdfDict.of({ N: appearance }));
  // LibPDF 0.4.2 always turns the field it signs into a zero-size widget on
  // the first page; it has no visible-signature option. Keep the placement
  // this stamp gave the widget.
  const pinned = new Set(["Rect", "P"]);
  const set = widget.set.bind(widget);
  widget.set = (key, value) => {
    const name = typeof key === "string" ? key : key.value;
    if (!pinned.has(name)) {
      set(key, value);
    }
  };

  const annotations = page.dict.getArray("Annots", (ref) => pdf.getObject(ref));
  if (annotations === undefined) {
    page.dict.set("Annots", new PdfArray([widgetRef]));
  } else {
    annotations.push(widgetRef);
  }
  return Result.ok(fieldName);
};
