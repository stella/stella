import type { DesktopOpenTarget } from "@/components/inspector/use-desktop-file-open";
import { getTranslator } from "@/i18n/i18n-store";
import { isDocxFile } from "@/lib/consts";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import {
  type DownloadReport,
  inspectDownload,
} from "@/lib/files/inspect-word-download";
import { downloadFile } from "@/lib/utils";

type Destination =
  | {
      kind: "matter";
      fieldId: string;
      workspaceId: string;
      target?: DesktopOpenTarget | null | undefined;
    }
  | { kind: "template" | "chat" | "report"; id: string };
export type DownloadQuestion = {
  id: number;
  batchName: string | null;
  report: Extract<DownloadReport, { status: "checked" }>;
  target: DesktopOpenTarget | null;
  answer: (save: boolean | "unavailable") => void;
};

// An inspection notice has its own action. Only dialogs wait for one another.
const inspectionNotices = (
  warn: (name: string, answer: (yes: boolean) => void) => () => void,
) => {
  const notices = new Map<string | symbol, () => void>();
  const warnUnchecked = (
    fileName: string,
    answer: (yes: boolean) => void,
    key: string | symbol = Symbol("unchecked"),
  ) => {
    const finish = (yes: boolean) => {
      if (notices.get(key) === stop) {
        notices.delete(key);
        answer(yes);
      }
    };
    const stop = () => {
      finish(false);
      dismiss();
    };
    notices.set(key, stop);
    const dismiss = warn(fileName, finish);
  };
  return {
    warnUnchecked,
    retire: (key: string) => notices.get(key)?.(),
    closeNotices: () => {
      for (const stop of notices.values()) {
        stop();
      }
    },
  };
};

export const createDownloadVisit = (
  show: (question: DownloadQuestion | null) => void,
  warn: (name: string, answer: (yes: boolean) => void) => () => void,
  inspect = inspectDownload,
  save = downloadFile,
) => {
  const fetching = new Map<string, Promise<void>>();
  const confirmed = new Set<string>();
  type Attempts = {
    identity: string;
    reads: Map<Blob, Promise<boolean>>;
    decisions: Map<string, Promise<boolean>>;
  };
  const pending = new Map<string, Attempts>();
  let visible: DownloadQuestion | null = null;
  let visibleName = "";
  let waiting = 0;
  let sequence = 0;
  let batch = false;
  let cancel: (() => void) | undefined;
  let live = true;
  const current = () => live;
  const { warnUnchecked, retire, closeNotices } = inspectionNotices(warn);
  let tail = Promise.resolve();
  const decide = async (
    fileName: string,
    report: DownloadQuestion["report"],
    target: DesktopOpenTarget | null,
  ) => {
    waiting++;
    if (waiting > 1) {
      batch = true;
      if (visible && !visible.batchName) {
        visible = { ...visible, batchName: visibleName };
        show(visible);
      }
    }
    await tail;
    if (!current()) {
      return false;
    }
    const answer = Promise.withResolvers<boolean | "unavailable">();
    cancel = () => answer.resolve(false);
    visibleName = fileName;
    sequence++;
    visible = {
      id: sequence,
      report,
      target,
      answer: answer.resolve,
      batchName: batch ? fileName : null,
    };
    show(visible);
    try {
      return await answer.promise;
    } finally {
      waiting--;
      if (!waiting) {
        batch = false;
      }
      visible = null;
      cancel = undefined;
      if (current()) {
        show(null);
      }
    }
  };
  const inspectAndOffer = async (
    source: Destination,
    blob: Blob,
    fileName: string,
    attempts: Attempts,
  ) => {
    if (!current()) {
      return false;
    }
    if (!isDocxFile({ name: fileName, type: blob.type })) {
      save(blob, fileName, "non-word");
      return true;
    }
    const report = await inspect(blob);
    if (!current()) {
      return false;
    }
    if (report.status === "unavailable") {
      const answer = Promise.withResolvers<boolean>();
      warnUnchecked(fileName, answer.resolve);
      if (!(await answer.promise) || !current()) {
        return false;
      }
      save(blob, fileName, "reviewed");
      return true;
    }
    const copy = JSON.stringify([attempts.identity, report.digest]);
    retire(copy);
    const key = JSON.stringify([attempts.identity, report]);
    const previous = attempts.decisions.get(key);
    if (previous) {
      return await previous;
    }
    if (
      confirmed.has(key) ||
      (!report.changes.length &&
        !report.comments.length &&
        !report.hidden.length)
    ) {
      save(blob, fileName, "reviewed");
      attempts.decisions.set(key, Promise.resolve(true));
      return true;
    }
    const decision = decide(
      fileName,
      report,
      source.kind === "matter" && source.target?.fileType === "docx"
        ? source.target
        : null,
    );
    tail = decision.then(() => undefined);
    const completed = decision.then((answer) => {
      if (!current() || answer === false) {
        return false;
      }
      if (answer === "unavailable") {
        // The notice owns the remaining choice. Release the initiating button
        // and never remember a download made without the question.
        warnUnchecked(
          fileName,
          (accepted) => {
            if (accepted) {
              save(blob, fileName, "reviewed");
            }
          },
          copy,
        );
        return false;
      }
      save(blob, fileName, "reviewed");
      confirmed.add(key);
      return true;
    });
    attempts.decisions.set(key, completed);
    return await completed;
  };
  // Claim the outgoing bytes before starting a worker, including when
  // inspection is unavailable. A later intentional download is independent.
  const offer = async (source: Destination, blob: Blob, fileName: string) => {
    const identity = JSON.stringify(
      source.kind === "matter"
        ? [source.kind, source.workspaceId, source.fieldId, fileName]
        : [source.kind, source.id, fileName],
    );
    const attempts: Attempts = pending.get(identity) ?? {
      identity,
      reads: new Map(),
      decisions: new Map(),
    };
    const previous = attempts.reads.get(blob);
    if (previous) {
      return await previous;
    }
    const task = inspectAndOffer(source, blob, fileName, attempts);
    attempts.reads.set(blob, task);
    pending.set(identity, attempts);
    try {
      return await task;
    } finally {
      attempts.reads.delete(blob);
      if (!attempts.reads.size) {
        pending.delete(identity);
      }
    }
  };
  return {
    offer,
    async once(key: string, start: () => Promise<void>) {
      const previous = fetching.get(key);
      if (previous) {
        await previous;
        return;
      }
      const request = start();
      fetching.set(key, request);
      try {
        await request;
      } finally {
        fetching.delete(key);
      }
    },
    close: () => {
      live = false;
      cancel?.();
      closeNotices();
      confirmed.clear();
    },
  };
};

let visit: ReturnType<typeof createDownloadVisit> | undefined;
export const registerDownloadVisit = (
  show: (question: DownloadQuestion | null) => void,
  warn: (name: string, answer: (yes: boolean) => void) => () => void,
  inspect = inspectDownload,
) => {
  const current = createDownloadVisit(show, warn, inspect);
  visit = current;
  return () => {
    current.close();
    if (visit === current) {
      visit = undefined;
    }
  };
};

// Bind before waiting for a file. Switching organization retires this visit.
export const prepareDelivery = (source: Destination) => {
  const owner = visit;
  const isCurrent = () => {
    if (!owner) {
      notifyUserProblem(
        "file-download",
        getTranslator()("workspaces.files.downloadFailed"),
      );
      return false;
    }
    return owner === visit;
  };
  const offer = async (blob: Blob, fileName: string) =>
    isCurrent() &&
    owner !== undefined &&
    (await owner.offer(source, blob, fileName));
  return { offer, isCurrent };
};

export const prepareDownload = (source: Destination) =>
  prepareDelivery(source).offer;

// Reserve the immutable version before the URL request. Separate fetches
// would create distinct blobs, including for files too large to inspect.
export const downloadVersionOnce = async (
  version: { workspaceId: string; fieldId: string; variant: string },
  start: () => Promise<void>,
) => {
  if (!visit) {
    await start();
    return;
  }
  await visit.once(
    JSON.stringify([version.workspaceId, version.fieldId, version.variant]),
    start,
  );
};
