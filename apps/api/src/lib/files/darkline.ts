import { Result } from "better-result";
import * as v from "valibot";

import { OCR_RENDER_MAX_SIDE } from "@/api/lib/document-processing-contract";
import { SubprocessError } from "@/api/lib/errors/tagged-errors";
import { PDF_WORKER_PARSE_ERROR_EXIT_CODE } from "@/api/lib/files/pdf-worker-protocol";
import { runtimeWorkerDir } from "@/api/lib/runtime-worker-path";
import { DARKLINE_EXECUTABLE, spawnBinaryWorker } from "@/api/lib/subprocess";

// The image installs the pinned CLI alongside its sandbox launcher.
// Source checkouts and portable Bun bundles have neither binary.
export const hasNativePdfWorker = () =>
  runtimeWorkerDir() === "/app/runtime/workers";

const pageSchema = v.object({
  schema: v.literal("reader.text/1"),
  page: v.pipe(v.number(), v.integer(), v.minValue(1)),
  text: v.string(),
});

const invalidResponse = () =>
  new SubprocessError({
    message: "Invalid PDF text worker response",
    exitCode: 0,
    termination: null,
  });

/** Each record is one page. Empty pages carry meaning for automatic OCR. */
export const parseDarklinePages = (output: Uint8Array) => {
  const decoded = Result.try(() =>
    new TextDecoder("utf-8", { fatal: true }).decode(output),
  );
  if (decoded.isErr()) {
    return Result.err(invalidResponse());
  }
  const pages: string[] = [];
  for (const line of decoded.value.trimEnd().split("\n")) {
    const json = Result.try((): unknown => JSON.parse(line));
    if (json.isErr()) {
      return Result.err(invalidResponse());
    }
    const page = v.safeParse(pageSchema, json.value);
    if (!page.success || page.output.page !== pages.length + 1) {
      return Result.err(invalidResponse());
    }
    pages.push(page.output.text);
  }
  return Result.ok(pages);
};

type NativePdfOptions = Pick<
  Parameters<typeof spawnBinaryWorker>[0],
  "stdin" | "timeoutMs" | "signal" | "maxRssBytes"
>;

const runDarkline = async ({
  args,
  ...options
}: NativePdfOptions & { args: string[]; maxOutputBytes: number }) => {
  const result = await spawnBinaryWorker({
    ...options,
    workerPath: DARKLINE_EXECUTABLE,
    args: [...args, "--quiet", "--threads", "1", "-"],
  });
  if (result.isOk()) {
    return result;
  }
  // Do not pass diagnostics containing input-derived strings to callers.
  const { exitCode, termination } = result.error;
  return Result.err(
    new SubprocessError({
      message: "Native PDF worker failed",
      exitCode: exitCode === 4 ? PDF_WORKER_PARSE_ERROR_EXIT_CODE : exitCode,
      termination,
    }),
  );
};

export const readDarklinePages = async (options: NativePdfOptions) => {
  const result = await runDarkline({
    ...options,
    args: ["text", "--json", "--ocr", "off"],
    maxOutputBytes: 8 * 1024 * 1024,
  });
  return result.isErr()
    ? Result.err(result.error)
    : parseDarklinePages(result.value);
};

export const renderDarklinePage = async ({
  edge,
  page,
  ...options
}: NativePdfOptions & { edge: number; page: number }) =>
  await runDarkline({
    ...options,
    args: [
      "render",
      "--raster-threads",
      "1",
      "--pages",
      String(page),
      "--thumbnail",
      String(edge),
      "--format",
      "png",
      "-o",
      "-",
    ],
    maxOutputBytes: edge * edge * 4 + 65_536,
  });

const points = v.pipe(v.number(), v.finite(), v.minValue(0.001));
const infoSchema = v.object({
  schema: v.literal("reader.info/1"),
  page_count: v.pipe(v.number(), v.integer(), v.minValue(1)),
  encrypted: v.boolean(),
  pages: v.array(
    v.object({
      page: v.number(),
      width: points,
      height: points,
      has_text: v.boolean(),
    }),
  ),
});

export const parseDarklineInfo = (bytes: Uint8Array) => {
  const json = Result.try((): unknown =>
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
  if (json.isErr()) {
    return Result.err(invalidResponse());
  }
  const parsed = v.safeParse(infoSchema, json.value);
  if (
    !parsed.success ||
    parsed.output.pages.length !== parsed.output.page_count ||
    parsed.output.pages.some((page, index) => page.page !== index + 1)
  ) {
    return Result.err(invalidResponse());
  }
  return Result.ok(parsed.output);
};

export const readDarklineInfo = async (options: NativePdfOptions) => {
  const result = await runDarkline({
    ...options,
    args: ["info", "--json"],
    maxOutputBytes: 8 * 1024 * 1024,
  });
  return result.isErr()
    ? Result.err(result.error)
    : parseDarklineInfo(result.value);
};

export const DARKLINE_PASSWORD_REQUIRED = 5;

export const ocrRenderEdge = ({
  width,
  height,
}: {
  width: number;
  height: number;
}) =>
  Math.min(
    // The CLI rounds the scaled bitmap up, sometimes by one extra pixel.
    OCR_RENDER_MAX_SIDE - 1,
    Math.max(1, Math.round((Math.max(width, height) * 300) / 72)),
  );
