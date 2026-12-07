import type { TypstOutputFormat } from "./compiler";

/**
 * The only files a template can read besides its own source, by path: the
 * seller's logo and the module the layouts share. Each is an in-memory
 * shadow file; nothing reaches the host.
 */
export const TYPST_INPUT_FILE_PATHS = {
  sellerLogo: "/seller-logo",
  common: "/common.typ",
} as const;

export type TypstInputFiles = Partial<
  Record<
    (typeof TYPST_INPUT_FILE_PATHS)[keyof typeof TYPST_INPUT_FILE_PATHS],
    Uint8Array
  >
>;

export type TypstWorkerRequest = {
  id: number;
  template: string;
  inputs: Record<string, string>;
  files: TypstInputFiles;
  format: TypstOutputFormat;
  maxOutputBytes: number;
};

export type TypstWorkerReply =
  | { type: "ready" }
  | {
      type: "rendered";
      id: number;
      bytes: Uint8Array;
      compileMs: number;
      memoryBytes: number;
      /** Highest process RSS the watchdog sampled so far. */
      peakRssBytes: number;
    }
  | {
      type: "failed";
      id: number;
      reason: "diagnostics" | "output-too-large" | "crashed";
      diagnostics: string[];
      memoryBytes: number;
      peakRssBytes: number;
    };

/** Signal the in-process watchdog raises when the memory cap is exceeded. */
export const TYPST_MEMORY_SIGNAL = "SIGUSR2";
