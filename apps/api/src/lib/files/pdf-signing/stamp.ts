import { panic, Result, TaggedError } from "better-result";
import * as pkijs from "pkijs";

import { declareFingerprintFields } from "@stll/errors";
import { Temporal } from "@stll/time";

import type { PdfSigningStamp, PdfSigningStampRotation } from "@/api/db/schema";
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
import type {
  SigningEditor,
  SigningField,
} from "@/api/lib/files/darkline-page-editor";
import { pdfStrokeColor } from "@/api/lib/files/pdf-color";
import { STAMP_BRAND_BLUE } from "@/api/lib/files/pdf-signing/stamp-colors";
import {
  boldStampFonts,
  type StampFonts,
} from "@/api/lib/files/pdf-signing/stamp-font";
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
import {
  pdfNumber,
  prepareTextGroups,
} from "@/api/lib/files/pdf-text-operators";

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

type PageBox = { height: number; width: number; x: number; y: number };

const stampPage = (pdf: SigningEditor, index: number) => {
  if (!Number.isSafeInteger(index) || index < 0) {
    return undefined;
  }
  const geometry = pdf.stampPage(index);
  if (!geometry) {
    return undefined;
  }
  const [x, y, width, height, rotation, userUnit] = geometry;
  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    userUnit === undefined ||
    !(rotation === 0 || rotation === 90 || rotation === 180 || rotation === 270)
  ) {
    return panic("Invalid stamp page geometry");
  }
  return { box: { x, y, width, height }, rotation, userUnit } satisfies {
    box: PageBox;
    rotation: StampRotation;
    userUnit: number;
  };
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
  pdf: SigningEditor;
}): StampPlacement => {
  const page = stampPage(pdf, pageIndex);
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

  const { box: crop, rotation } = page;
  const turned = rotation === 90 || rotation === 270;
  const displayedWidth = turned ? crop.height : crop.width;
  const displayedHeight = turned ? crop.width : crop.height;
  const width = box.width * displayedWidth;
  const height = box.height * displayedHeight;
  const userUnit = page.userUnit;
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

export const addSignatureStamp = ({
  field,
  fonts,
  lines,
  pdf,
  stamp,
}: {
  /** See `stamp-font.ts`. */
  fonts: StampFonts;
  field: SigningField;
  lines: ReturnType<typeof stampLines>;
  pdf: SigningEditor;
  stamp: SignatureStamp;
}): Result<void, PdfSigningStampError> => {
  const page = stampPage(pdf, stamp.pageIndex);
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
    unit: 1 / page.userUnit,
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
  const text = prepareTextGroups([layout.rows]);
  for (const font of text.fonts) {
    field.font(
      pdf,
      font.resource,
      font.name,
      font.bytes,
      font.unicode,
      new Float64Array([
        ...font.bbox,
        font.italicAngle,
        font.ascent,
        font.descent,
        font.capHeight,
      ]),
      new Uint32Array(font.widths.flat()),
    );
  }
  const operators = [
    ...(layout.rule === null ? [] : drawStampRule(layout.rule)),
    ...(layout.mark === null ? [] : drawStampMark(layout.mark)),
    "BT",
    ...text.operators.flat(),
    "ET",
  ];

  field.stamp(
    pdf,
    stamp.pageIndex,
    new Float64Array(stamp.rect),
    new Float64Array([width, height]),
    new Float64Array([...APPEARANCE_MATRIX[stamp.rotation], 0, 0]),
    new TextEncoder().encode(operators.join("\n")),
  );
  return Result.ok(undefined);
};
