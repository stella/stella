import { panic, Result } from "better-result";

import type { StoredCorpusValidationError } from "@/api/lib/errors/tagged-errors";
import type { UnheldCorpusAddresses } from "@/api/lib/legal-search/corpus-address-holds";
import { prepareCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import type {
  CorpusWriteOutcome,
  WriteCorpusInput,
  WriteCorpusResult,
} from "@/api/lib/legal-search/corpus-storage";

/**
 * A corpus write by a writer that reserves nothing, which is every statute
 * writer. The addresses follow from the content, so a removal of an earlier
 * copy may still take what is uploaded now. The writer asks before the upload,
 * and points its row at the objects only in a transaction that holds their
 * locks and finds them still unheld (`corpus-address-holds.ts`).
 */
export type UnreservedCorpusWrite =
  /** One of the addresses is being removed. Nothing was uploaded. */
  | { type: "address-held" }
  /** The objects were uploaded to addresses nobody was removing before. */
  | {
      type: "uploaded";
      outcome: Extract<CorpusWriteOutcome, { type: "written" }>;
      unheld: UnheldCorpusAddresses;
    }
  /** Nothing to upload: the row keeps what it has, or there is no document. */
  | {
      type: "nothing-to-upload";
      outcome: Exclude<CorpusWriteOutcome, { type: "written" }>;
    };

type WriteUnreservedCorpusDocumentOptions = {
  input: WriteCorpusInput;
  askForUnheld: (
    addresses: readonly string[],
  ) => Promise<UnheldCorpusAddresses | null>;
  /** The caller's corpus object writer; this module uploads nothing itself. */
  write: (
    input: WriteCorpusInput,
  ) => Promise<Result<CorpusWriteOutcome, StoredCorpusValidationError>>;
};

const addressesOf = ({
  textKey,
  sectionsKey,
  astKey,
}: WriteCorpusResult): readonly string[] => [textKey, sectionsKey, astKey];

export const writeUnreservedCorpusDocument = async ({
  input: uncheckedInput,
  askForUnheld,
  write,
}: WriteUnreservedCorpusDocumentOptions): Promise<
  Result<UnreservedCorpusWrite, StoredCorpusValidationError>
> => {
  const prepared = prepareCorpusDocumentWrite(uncheckedInput);
  if (prepared.isErr()) {
    return Result.err(prepared.error);
  }
  const { input, plan } = prepared.value;
  const planned = plan.type === "put" ? addressesOf(plan.written) : [];
  const unheld = planned.length === 0 ? null : await askForUnheld(planned);
  if (planned.length > 0 && unheld === null) {
    return Result.ok({ type: "address-held" });
  }
  const written = await write(input);
  if (written.isErr()) {
    return Result.err(written.error);
  }
  const outcome = written.value;
  if (outcome.type !== "written") {
    return Result.ok({ type: "nothing-to-upload", outcome });
  }
  // Nobody asked about an address the plan did not name.
  if (
    unheld === null ||
    addressesOf(outcome.written).some(
      (address) => !unheld.addresses.includes(address),
    )
  ) {
    return panic("A corpus write did not follow its own plan");
  }
  return Result.ok({ type: "uploaded", outcome, unheld });
};
