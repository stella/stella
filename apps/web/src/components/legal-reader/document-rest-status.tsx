import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { RecoverableErrorStatus } from "@/components/recoverable-error-status";

/**
 * How the rest of a document is coming in after its head: a page rendered
 * on a server shows the head, and the browser reads the whole document
 * once the page is on screen (see `SERVER_RENDER_DOCUMENT_WINDOW`).
 */
export type DocumentRest =
  | { type: "complete" }
  | { type: "loading" }
  | { type: "failed"; retry: () => void };

export const DOCUMENT_REST_COMPLETE: DocumentRest = { type: "complete" };

type DocumentRestStatusProps = {
  rest: DocumentRest;
  /** What the reader is told while the rest loads. */
  loadingMessage: string;
  /** What the reader is told when it does not, beside a retry. */
  failedMessage: string;
};

/**
 * What follows a document's head while the rest of it is read: a quiet note
 * while it loads, and a way to read it again when it fails. Nothing once the
 * whole document is on screen.
 */
export const DocumentRestStatus = ({
  rest,
  loadingMessage,
  failedMessage,
}: DocumentRestStatusProps) => {
  const t = useTranslations();

  switch (rest.type) {
    case "complete":
      return null;
    case "loading":
      return (
        <p
          aria-live="polite"
          className="text-muted-foreground py-8 text-center text-sm"
          role="status"
        >
          {loadingMessage}
        </p>
      );
    case "failed":
      return (
        <RecoverableErrorStatus
          className="flex flex-col items-center gap-2 py-8"
          message={failedMessage}
          messageClassName="text-muted-foreground text-sm"
          actions={
            <Button onClick={rest.retry} size="sm" variant="outline">
              {t("common.retry")}
            </Button>
          }
        />
      );
    default:
      rest satisfies never;
      return panic("Unhandled document rest state");
  }
};
