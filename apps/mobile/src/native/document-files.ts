import { panic, Result, TaggedError } from "better-result";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

/** A document's file on this phone, for as long as its viewer is open. */
export type OpenedFile = {
  readonly uri: string;
  readonly size: number;
};

type DocumentFilesModule = {
  readonly download: (url: string, fileName: string) => Promise<OpenedFile>;
  readonly readBase64: (
    uri: string,
    offset: number,
    length: number,
  ) => Promise<string>;
  /** Settles when the person closes the preview. */
  readonly preview?: (uri: string) => Promise<void>;
  readonly discard: (uri: string) => void;
};

// Quick Look is an iOS-only capability.
const files = requireOptionalNativeModule<DocumentFilesModule>("DocumentFiles");
const preview = Platform.OS === "ios" ? files?.preview?.bind(files) : undefined;
export const canPreviewFiles = () => preview !== undefined;

export class DocumentDownloadError extends TaggedError(
  "DocumentDownloadError",
)<{
  message: string;
  /** No connection, rather than a refusal or a broken file. */
  offline: boolean;
  cause?: unknown;
}> {}

const codeOf = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause
    ? String(cause.code)
    : undefined;

/** Whether this build can open files natively. */
export const canOpenFiles = (): boolean => files !== null;

/** Downloads a document's file from its short-lived link into protected caches. */
export const downloadDocument = async (
  url: string,
  fileName: string,
): Promise<Result<OpenedFile, DocumentDownloadError>> =>
  files === null
    ? Result.err(
        new DocumentDownloadError({
          message: "This build cannot open documents",
          offline: false,
        }),
      )
    : await Result.tryPromise({
        try: async () => await files.download(url, fileName),
        catch: (cause) =>
          new DocumentDownloadError({
            message: "The document could not be downloaded",
            offline: codeOf(cause) === "ERR_DOCUMENT_OFFLINE",
            cause,
          }),
      });

/** `length` bytes of an opened file from `offset`, in base64. */
export const readOpenedFile = async (
  file: OpenedFile,
  offset: number,
  length: number,
): Promise<string> =>
  files === null
    ? panic("Missing document module")
    : await files.readBase64(file.uri, offset, length);

export class DocumentPreviewError extends TaggedError("DocumentPreviewError")<{
  message: string;
  /** A preview is already open, so this one was not needed. */
  busy: boolean;
  cause?: unknown;
}> {}

/** Shows an opened file in Quick Look; settles when it closes. */
export const previewOpenedFile = async (
  file: OpenedFile,
): Promise<Result<void, DocumentPreviewError>> =>
  preview === undefined
    ? Result.err(
        new DocumentPreviewError({
          message: "System preview unavailable",
          busy: false,
        }),
      )
    : await Result.tryPromise({
        try: async () => {
          await preview(file.uri);
        },
        catch: (cause) =>
          new DocumentPreviewError({
            message: "The preview could not be opened",
            busy: codeOf(cause) === "ERR_DOCUMENT_BUSY",
            cause,
          }),
      });

/** Removes an opened file from the phone. */
export const discardOpenedFile = (file: OpenedFile): void => {
  files?.discard(file.uri);
};
