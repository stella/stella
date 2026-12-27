import interBoldPath from "./fonts/Inter-Bold.ttf" with { type: "file" };
import interMediumPath from "./fonts/Inter-Medium.ttf" with { type: "file" };
import interSemiBoldPath from "./fonts/Inter-SemiBold.ttf" with { type: "file" };
import sourceSerifRegularPath from "./fonts/SourceSerif4-Regular.ttf" with { type: "file" };
import sourceSerifSemiboldPath from "./fonts/SourceSerif4-Semibold.ttf" with { type: "file" };
import { interRegularPath } from "./inter-regular";
import type { TypstInputFiles } from "./protocol";

/**
 * The only fonts a template can use. Inter covers Latin with full Central
 * European diacritics and tabular figures; Source Serif 4 sets the chambers
 * layout's text with the same Latin coverage. A host may provide fallback
 * fonts for other scripts. Inter and Source Serif 4 are
 * under the SIL Open Font License (licences beside them). Nothing is read
 * from the host.
 */
const TYPST_FONT_PATHS = [
  interRegularPath,
  interMediumPath,
  interSemiBoldPath,
  interBoldPath,
  sourceSerifRegularPath,
  sourceSerifSemiboldPath,
] as const;

export type TypstOutputFormat = "pdf" | "vector";

type TypstCompileOutcome =
  | { status: "ok"; bytes: Uint8Array }
  | { status: "error"; diagnostics: string[] };

/** Typst's structured diagnostics: returned, never thrown. */
const DIAGNOSTICS_FULL = 2;
const MAIN_PATH = "/main.typ";

type TypstWasmCompiler = {
  compile: (input: {
    template: string;
    inputs: Record<string, string>;
    files: TypstInputFiles;
    format: TypstOutputFormat;
  }) => TypstCompileOutcome;
  /** Current size of the compiler's linear memory; it never shrinks. */
  memoryBytes: () => number;
};

/** The host resolves the WASM asset and supplies a fresh compiler builder. */
export type TypstRuntime = {
  fallbackFonts: readonly string[];
  initialize: () => Promise<{
    memory: { buffer: { byteLength: number } };
    builder: {
      set_dummy_access_model: () => void;
      add_raw_font: (bytes: Uint8Array) => Promise<void>;
      build: () => Promise<{
        reset_shadow: () => void;
        add_source: (path: string, text: string) => void;
        map_shadow: (path: string, bytes: Uint8Array) => void;
        compile: (
          main: string,
          inputs: string[][],
          format: string,
          diagnostics: number,
        ) => unknown;
      }>;
    };
  }>;
};

const isDiagnosticList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * Builds the WASM Typst compiler with no file system: the access model is the
 * dummy one, so `read`, `image`, `json`, `plugin` and package imports of any
 * path other than the in-memory main file and the given input files fail
 * with "access denied". Data reaches the template only through `sys.inputs`
 * and those files.
 */
export const createTypstWasmCompiler = async ({
  initialize,
  fallbackFonts,
}: TypstRuntime): Promise<TypstWasmCompiler> => {
  const { builder, memory } = await initialize();
  builder.set_dummy_access_model();
  for (const path of [...TYPST_FONT_PATHS, ...fallbackFonts]) {
    await builder.add_raw_font(
      new Uint8Array(await Bun.file(path).arrayBuffer()),
    );
  }
  const compiler = await builder.build();
  return {
    compile: ({ template, inputs, files, format }) => {
      compiler.reset_shadow();
      compiler.add_source(MAIN_PATH, template);
      for (const [path, bytes] of Object.entries(files)) {
        compiler.map_shadow(path, bytes);
      }
      const result: unknown = compiler.compile(
        MAIN_PATH,
        Object.entries(inputs),
        format,
        DIAGNOSTICS_FULL,
      );
      if (typeof result === "object" && result !== null) {
        if ("result" in result && result.result instanceof Uint8Array) {
          return { status: "ok", bytes: result.result };
        }
        if ("diagnostics" in result && isDiagnosticList(result.diagnostics)) {
          return { status: "error", diagnostics: result.diagnostics };
        }
      }
      return {
        status: "error",
        diagnostics: ["Typst returned neither a document nor diagnostics"],
      };
    },
    memoryBytes: () => memory.buffer.byteLength,
  };
};
