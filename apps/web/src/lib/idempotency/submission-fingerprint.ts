import { createSubmitFingerprint } from "@/lib/idempotency/idempotent-submit-fingerprint";
import {
  readSubmittedFiles,
  submittedFileToken,
} from "@/lib/idempotency/submitted-files";

const fingerprintOf = createSubmitFingerprint(submittedFileToken);

/**
 * What a submission's key belongs to. Only the two functions below make one,
 * so a body that holds an unread file never reaches a key.
 */
export class SubmissionFingerprint {
  readonly #value: string;

  private constructor(value: string) {
    this.#value = value;
  }

  get value() {
    return this.#value;
  }

  /** The same submission on one day. */
  onDay(day: string) {
    return new SubmissionFingerprint(JSON.stringify([this.#value, day]));
  }

  /** Answers at once when there is no file left to read. */
  static of(
    body: unknown,
  ): SubmissionFingerprint | Promise<SubmissionFingerprint> {
    const reading = readSubmittedFiles(body);
    const read = () => new SubmissionFingerprint(fingerprintOf(body));
    return reading === undefined ? read() : reading.then(read);
  }

  static ofFileFree<TBody>(body: FileFree<TBody>) {
    return new SubmissionFingerprint(fingerprintOf(body));
  }
}

type Primitive = string | number | boolean | bigint | symbol | null | undefined;

/**
 * The body itself, or `never` in the place of a file and of a value that may
 * be one. A generic body is refused as well: its caller cannot know.
 */
export type FileFree<TBody> = unknown extends TBody
  ? never
  : TBody extends Primitive | Date
    ? TBody
    : TBody extends Blob
      ? never
      : { [Key in keyof TBody]: FileFree<TBody[Key]> };
