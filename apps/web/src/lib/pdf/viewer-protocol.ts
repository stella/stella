import type { PDFAttachment } from "./parse-attachments";

export type PageGeometry = {
  width: number;
  height: number;
  matrix: Float64Array;
};
export type ViewerLine = {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  angle: number;
};
export type ViewerRequest =
  | { op: "attachments" }
  | { op: "open"; bytes: Uint8Array; password?: string }
  | { op: "geometry" | "check" | "lines" | "glyphs"; page: number }
  | { op: "caret"; page: number; x: number; y: number }
  | {
      op: "paint";
      page: number;
      width: number;
      height: number;
      annotations: boolean;
      scale?: number;
    };
export type ViewerReply =
  | { op: "glyphs"; text: string; boxes: Float32Array }
  | { op: "attachments"; files: PDFAttachment[] }
  | { op: "open"; count: number; xfa: boolean; encrypted: boolean }
  | { op: "geometry"; geometry: PageGeometry }
  | { op: "paint"; pixels: Uint8Array }
  | { op: "lines"; lines: ViewerLine[] }
  | { op: "caret"; offset: number }
  | { op: "check"; safe: boolean }
  | { op: "error"; message: string };
export type ViewerMessage = {
  id: number;
  file: number;
  request: ViewerRequest;
};
export type ViewerResult = { id: number; reply: ViewerReply };
