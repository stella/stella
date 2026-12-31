import { CappedItems } from "@stll/ui/capped-items";
import { stellaToast } from "@stll/ui/toast";

import { DocumentIcon } from "@/components/document-icon";
import { actionAdmissionOutcome } from "@/lib/errors/action-admission";
import { APIError, isPageRefusal } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import {
  notifyUserError,
  notifyUserProblem,
  reportUserVisibleError,
} from "@/lib/errors/user-toast";
import type { FailedUpload } from "@/lib/upload-queue";

const MAX_DISPLAYED_FAILURES = 3;

type UploadFailureToastLabels = {
  reasonFallback: string;
  additionalFailures: (count: number) => string;
  retryFailed: (count: number) => string;
};

type ShowUploadFailureToastOptions = {
  toastId: string;
  title: string;
  type: "error" | "warning";
  failures: FailedUpload[];
  labels: UploadFailureToastLabels;
  onRetry: () => void;
};

export const showUploadFailureToast = ({
  toastId,
  title,
  type,
  failures,
  labels,
  onRetry,
}: ShowUploadFailureToastOptions): void => {
  const retryableCount = failures.filter(
    ({ disposition }) => disposition === "retryable",
  ).length;
  const options = {
    description: (
      <UploadFailureDescription failures={failures} labels={labels} />
    ),
    timeout: 0,
    action:
      retryableCount === 0
        ? undefined
        : {
            label: labels.retryFailed(retryableCount),
            onClick: onRetry,
            resultReportedInToast: true as const,
          },
  };
  if (type === "error") {
    // A batch refused only by action admission keeps the refusal notice that
    // notifyUserError shows for it; any other failure lists the files.
    const refusal = failures.every(
      ({ error }) => actionAdmissionOutcome(error) !== undefined,
    )
      ? failures.at(0)?.error
      : undefined;
    if (refusal !== undefined) {
      notifyUserError(refusal, title, { toastId, ...options });
      return;
    }
    const reported = failures.filter(({ error }) => !isRefusedForPage(error));
    if (reported.length === 0) {
      // The page's own notice says what happened; nothing went wrong here.
      stellaToast.update(toastId, { type: "warning", title, ...options });
      return;
    }
    for (const { error } of reported) {
      reportUserVisibleError(error, undefined, undefined);
    }
    notifyUserProblem("reported", title, { toastId, ...options });
    return;
  }
  stellaToast.update(toastId, { type: "warning", title, ...options });
};

const UploadFailureDescription = ({
  failures,
  labels,
}: {
  failures: FailedUpload[];
  labels: UploadFailureToastLabels;
}) => (
  <span className="block">
    <CappedItems
      items={failures}
      labels={{ showMore: labels.additionalFailures }}
      limit={MAX_DISPLAYED_FAILURES}
      placement="text"
    >
      {({ file, error }) => (
        <span className="block" key={failureRowKey(file)}>
          <DocumentIcon
            className="me-1 inline-block size-4"
            fileName={file.name}
            mimeType={file.type}
          />
          <bdi>{file.name}</bdi>: {failureReason(error, labels.reasonFallback)}
        </span>
      )}
    </CappedItems>
  </span>
);

// Files from different dropped folders can share a name; the File object is
// the row's identity.
const failureRowKeys = new WeakMap<File, string>();
let nextFailureRowKey = 0;
const failureRowKey = (file: File): string => {
  const known = failureRowKeys.get(file);
  if (known !== undefined) {
    return known;
  }
  nextFailureRowKey += 1;
  const key = `upload-failure-${String(nextFailureRowKey)}`;
  failureRowKeys.set(file, key);
  return key;
};

/** The notice of a held page says why and what to do; the files wait here. */
const isRefusedForPage = (error: Error): boolean =>
  APIError.is(error) && isPageRefusal(error);

const failureReason = (error: Error, fallback: string): string => {
  if (isRefusedForPage(error)) {
    return fallback;
  }
  return APIError.is(error)
    ? error.message
    : userErrorFromThrown(error, fallback);
};
