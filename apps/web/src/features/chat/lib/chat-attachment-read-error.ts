import { TaggedError } from "better-result";

/**
 * The browser could not read an attached file, most often because it was
 * moved, changed or deleted on disk after it was attached (a DOM
 * `NotReadableError` or `NotFoundError`). Nothing was sent; only attaching
 * the file again helps.
 */
export class ChatAttachmentReadError extends TaggedError(
  "ChatAttachmentReadError",
)<{ message: string; cause: unknown }> {}
