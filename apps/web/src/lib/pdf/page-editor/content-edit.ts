import { panic } from "better-result";
import * as v from "valibot";

import { BRAND_SRGB } from "@stll/brand";
import { PdfDocument } from "@stll/pdf-engine";
import { DocumentEditor } from "@stll/pdf-engine/content";
import {
  IMAGE_PIXELS_MAX,
  readImageHeader,
} from "@stll/pdf-engine/image-header";
import { rawBytesCarrySignature } from "@stll/pdf-engine/signatures";

import { rotationOf } from "../viewer-geometry";
import { MAX_PAGE_EDITOR_SOURCE_BYTES } from "./page-editor-protocol";

const coordinate = v.pipe(v.number(), v.finite());
const bounds = v.tuple([coordinate, coordinate, coordinate, coordinate]);
const spans = v.array(v.object({ text: v.string(), bounds }));
const images = v.array(
  v.object({
    id: v.string(),
    bounds,
    movable: v.boolean(),
    replaceable: v.boolean(),
  }),
);
export type Bounds = v.InferOutput<typeof bounds>;
export type PlacedImage = v.InferOutput<typeof images>[number];
export type Shape = "rectangle" | "ellipse" | "line" | "arrow" | "ink";
const lineSchema = v.object({
  text: v.string(),
  size: coordinate,
  font: v.string(),
});
const readLine = (editor: DocumentEditor, index: number, box: Float64Array) =>
  v.parse(lineSchema, JSON.parse(editor.lineInfo(index, box)));
export type TextStyle = { size: number; bold: boolean; italic: boolean };
export type TextRun = TextStyle & { text: string; font: string };
const standardFace = ({ bold, italic }: TextStyle) => {
  if (bold) {
    return italic ? "boldItalic" : "bold";
  }
  return italic ? "italic" : "regular";
};
export type ContentCommand =
  | { type: "inspect" }
  | { type: "unsignedCopy" }
  | { type: "read"; angle: number; bounds: Bounds; expected: string }
  | {
      type: "replace";
      bounds: Bounds;
      text: string;
      original: TextRun;
      style: TextStyle;
    }
  | {
      type: "text";
      bounds: Bounds;
      text: string;
      size: number;
      bold: boolean;
      italic: boolean;
    }
  | { type: "shape"; kind: Shape; points: number[] }
  | { type: "image"; bounds: Bounds; id: string; file: File }
  | { type: "move"; bounds: Bounds; id: string }
  | { type: "replaceImage"; id: string; file: File };

export type EditRequest = {
  bytes: Uint8Array;
  page: number;
  command: ContentCommand;
};

const preview = (bytes: Uint8Array, page: number, editor: DocumentEditor) => {
  const doc = new PdfDocument(bytes);
  try {
    if (doc.hasXfa || !doc.pageCount) {
      return null;
    }
    const index = Math.min(page, doc.pageCount) - 1;
    const width = doc.width(index);
    const height = doc.height(index);
    if (!(height > 0 && width > 0)) {
      return null;
    }
    const angle =
      (rotationOf({ matrix: doc.transform(index), width, height }) * Math.PI) /
      180;
    return {
      page: index + 1,
      count: doc.pageCount,
      width,
      height,
      lines: v
        .parse(spans, JSON.parse(editor.textSpans(index)))
        .map((span) => ({ ...span, angle })),
      images: v.parse(images, JSON.parse(editor.placedImages(index))),
    };
  } finally {
    doc.free();
  }
};
export type ContentPreview = NonNullable<ReturnType<typeof preview>>;
export type EditReply =
  | { type: "blocked" | "failed" | "signed" }
  | { type: "prepared"; bytes: Uint8Array; preview: ContentPreview }
  | { type: "ready"; preview: ContentPreview }
  | { type: "line"; angle: number; run: TextRun; bounds: Bounds }
  | { type: "changed"; bytes: Uint8Array; preview: ContentPreview };

/** What saved bytes show when they are opened afresh. */
const reopenedPreview = (bytes: Uint8Array, page: number) => {
  const reopened = new DocumentEditor(bytes);
  try {
    return reopened.protected ? null : preview(bytes, page, reopened);
  } finally {
    reopened.free();
  }
};

const readablePageCount = (bytes: Uint8Array) => {
  const doc = new PdfDocument(bytes);
  try {
    return doc.hasXfa ? 0 : doc.pageCount;
  } finally {
    doc.free();
  }
};

const signedPreview = (
  editor: DocumentEditor,
  { bytes, page, command }: EditRequest,
): EditReply => {
  const pageCount = readablePageCount(bytes);
  if (!pageCount) {
    return { type: "blocked" };
  }
  if (command.type === "inspect") {
    return { type: "signed" };
  }
  if (command.type !== "unsignedCopy") {
    return { type: "blocked" };
  }
  const copy = editor.unsignedCopy();
  if (
    copy.byteLength > MAX_PAGE_EDITOR_SOURCE_BYTES ||
    rawBytesCarrySignature(copy)
  ) {
    return { type: "blocked" };
  }
  const result = reopenedPreview(copy, page);
  return result?.count === pageCount
    ? { type: "prepared", bytes: copy, preview: result }
    : { type: "blocked" };
};

export const editContent = async (request: EditRequest): Promise<EditReply> => {
  if (request.bytes.byteLength > MAX_PAGE_EDITOR_SOURCE_BYTES) {
    return { type: "blocked" };
  }
  const editor = new DocumentEditor(request.bytes);
  try {
    return await runCommand(editor, request);
  } finally {
    editor.free();
  }
};

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const runCommand = async (
  editor: DocumentEditor,
  { bytes, page, command }: EditRequest,
): Promise<EditReply> => {
  const signed = rawBytesCarrySignature(bytes);
  if (signed || editor.protected || command.type === "unsignedCopy") {
    return signed &&
      editor.certification() === undefined &&
      editor.annotationsAllowed()
      ? signedPreview(editor, { bytes, page, command })
      : { type: "blocked" };
  }
  const index = page - 1;
  switch (command.type) {
    case "inspect": {
      const result = preview(bytes, page, editor);
      return result ? { type: "ready", preview: result } : { type: "blocked" };
    }
    case "read": {
      const { text, size, font } = readLine(
        editor,
        index,
        new Float64Array(command.bounds),
      );
      return size > 0 &&
        text.trim().length > 0 &&
        text.trim() === command.expected.trim()
        ? {
            type: "line",
            angle: command.angle,
            run: {
              text,
              size,
              font,
              bold: /bold/iu.test(font),
              italic: /italic|oblique/iu.test(font),
            },
            bounds: command.bounds,
          }
        : { type: "failed" };
    }
    case "replace": {
      const box = new Float64Array(command.bounds);
      const { original, style } = command;
      const source = readLine(editor, index, box);
      if (
        source.text !== original.text ||
        source.size !== original.size ||
        source.font !== original.font
      ) {
        return { type: "failed" };
      }
      editor.replaceLine(
        index,
        box,
        command.text,
        style.size === source.size ? undefined : style.size,
        standardFace(original) === standardFace(style)
          ? undefined
          : standardFace(style),
      );
      break;
    }
    case "text":
      editor.addTextBox(
        index,
        new Float64Array(command.bounds),
        command.text,
        command.size,
        command.bold,
        command.italic,
      );
      break;
    case "shape":
      editor.addShape(
        index,
        command.kind,
        new Float64Array(command.points),
        new Float64Array(BRAND_SRGB.black),
        1.5,
      );
      break;
    case "move":
      editor.moveImage(index, command.id, new Float64Array(command.bounds));
      break;
    case "image":
    case "replaceImage": {
      const { file } = command;
      if (
        file.size > MAX_IMAGE_BYTES ||
        (file.type !== "image/png" && file.type !== "image/jpeg")
      ) {
        return { type: "failed" };
      }
      const data = new Uint8Array(await file.arrayBuffer());
      const header = readImageHeader(data, file.type);
      if (!header || header.width * header.height > IMAGE_PIXELS_MAX) {
        return { type: "failed" };
      }
      const name = file.type === "image/png" ? "image.png" : "image.jpg";
      if (command.type === "image") {
        editor.addImage(
          index,
          new Float64Array(command.bounds),
          command.id,
          name,
          data,
        );
      } else {
        editor.replaceImage(index, command.id, name, data);
      }
      break;
    }
    default:
      command satisfies never;
      return panic("Unknown PDF edit");
  }
  const output = editor.save();
  if (output.byteLength > MAX_PAGE_EDITOR_SOURCE_BYTES) {
    return { type: "failed" };
  }
  const result = reopenedPreview(output, page);
  return result
    ? { type: "changed", bytes: output, preview: result }
    : { type: "failed" };
};
