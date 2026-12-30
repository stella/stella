import { expect, test } from "bun:test";

import { DOCUMENT_PROPERTIES_MAX_BYTES } from "@stll/api-contract";

import { downloadFile } from "@/lib/utils";

import { type DownloadReport, inspectDownload } from "./inspect-word-download";
import { createDownloadVisit, type DownloadQuestion } from "./word-download";

const matter = { kind: "matter", fieldId: "a", workspaceId: "matter" } as const;
const changed: DownloadReport = {
  status: "checked",
  digest: "one",
  changes: ["header"],
  comments: [],
  hidden: [],
};
const doc = new Blob(["first"]);
const name = "Terms.docx";

const setup = () => {
  const prompts: DownloadQuestion[] = [];
  const saved: Blob[] = [];
  const warnings: string[] = [];
  let report: DownloadReport = changed;
  let next = Promise.withResolvers<DownloadQuestion>();
  const visit = createDownloadVisit(
    (question) => {
      if (question) {
        prompts.push(question);
        next.resolve(question);
      }
    },
    (file, answer) => {
      warnings.push(file);
      answer(warnings.length === 1);
      return () => undefined;
    },
    async () => report,
    (blob) => {
      saved.push(blob);
    },
  );
  return {
    visit,
    prompts,
    saved,
    warnings,
    inspect: (value: DownloadReport) => {
      report = value;
    },
    ask: async () => {
      const q = await next.promise;
      next = Promise.withResolvers<DownloadQuestion>();
      return q;
    },
  };
};

test("clean bytes save immediately, an unavailable check holds the file for the notice every time", async () => {
  const { visit, prompts, saved, inspect, warnings } = setup();
  inspect({ ...changed, changes: [] });
  expect(await visit.offer(matter, doc, name)).toBe(true);
  expect(prompts).toHaveLength(0);
  inspect({ status: "unavailable" });
  for (const yes of [true, false]) {
    const pending = visit.offer(matter, doc, name);

    expect(await pending).toBe(yes);
  }
  expect(saved).toHaveLength(2);
  expect(warnings).toEqual([name, name]);
  expect(prompts).toHaveLength(0);
});

test("only Download anyway remembers the exact file, bytes and findings within this visit", async () => {
  const { visit, prompts, saved, inspect, ask } = setup();
  const cancel = visit.offer(matter, doc, name);
  (await ask()).answer(false);
  expect(await cancel).toBe(false);
  const first = visit.offer(matter, doc, name);
  const second = visit.offer(matter, doc, name);
  (await ask()).answer(true);
  expect(await Promise.all([first, second])).toEqual([true, true]);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toBe(doc);
  expect(await visit.offer(matter, doc, name)).toBe(true);
  expect(prompts).toHaveLength(2);
  const other = visit.offer({ ...matter, fieldId: "b" }, doc, name);
  (await ask()).answer(false);
  expect(await other).toBe(false);
  inspect({ ...changed, comments: ["body"] });
  const altered = visit.offer(matter, doc, name);
  (await ask()).answer(false);
  expect(await altered).toBe(false);
  inspect({ ...changed, digest: "two" });
  const newer = new Blob(["new"]);
  const again = visit.offer(matter, newer, name);
  (await ask()).answer(true);
  expect(await again).toBe(true);
  expect(saved.at(-1)).toBe(newer);
});

test("a change of account retires questions, queued files and in-flight fetches", async () => {
  const { visit, ask, saved } = setup();
  const current = visit.offer(matter, doc, name);
  const queued = visit.offer({ kind: "template", id: "t" }, doc, name);
  const pending = await ask();
  visit.close();
  pending.answer(true);
  expect(await current).toBe(false);
  expect(await queued).toBe(false);
  expect(await visit.offer({ kind: "chat", id: "c" }, doc, name)).toBe(false);
  expect(saved).toHaveLength(0);
});

test("an oversized document never needs to be read", async () => {
  class Large extends Blob {
    override get size() {
      return DOCUMENT_PROPERTIES_MAX_BYTES + 1;
    }
  }
  expect(await inspectDownload(new Large())).toEqual({ status: "unavailable" });
});

test("a current Word file can open in the desktop app without approving this or any later download", async () => {
  const { visit, ask, saved } = setup();
  const target = {
    entityId: "entity",
    workspaceId: matter.workspaceId,
    propertyId: "property",
    fileType: "docx",
  } as const;
  const open = visit.offer({ ...matter, target }, doc, name);
  const choice = await ask();
  expect(choice.target).toEqual(target);
  choice.answer(false);
  expect(await open).toBe(false);
  const original = visit.offer(matter, doc, name);
  const question = await ask();
  expect(question.target).toBeNull();
  question.answer(false);
  expect(await original).toBe(false);
  expect(saved).toHaveLength(0);
});

test("questions about distinct files wait their turn and keep their own outgoing bytes", async () => {
  const { visit, ask, saved, prompts } = setup();
  const first = visit.offer({ kind: "chat", id: "answer" }, doc, name);
  const firstQuestion = await ask();
  const secondFile = new Blob(["second"]);
  const second = visit.offer(
    { kind: "template", id: "template" },
    secondFile,
    "Addendum.docx",
  );
  expect(firstQuestion.target).toBeNull();
  expect(prompts).toHaveLength(1);
  const renamed = await ask();
  expect(renamed.answer).toBe(firstQuestion.answer);
  expect(renamed.batchName).toBe(name);
  firstQuestion.answer(false);
  expect(await first).toBe(false);
  const secondQuestion = await ask();
  expect(secondQuestion.target).toBeNull();
  expect(secondQuestion.batchName).toBe("Addendum.docx");
  secondQuestion.answer(true);
  expect(await second).toBe(true);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toBe(secondFile);
});

test("one inspection and one notice for simultaneous saves, even if the check cannot finish", async () => {
  const result = Promise.withResolvers<DownloadReport>();
  let reads = 0;
  let notices = 0;
  const saved: Blob[] = [];
  const visit = createDownloadVisit(
    () => undefined,
    (_file, answer) => {
      notices++;
      answer(true);
      return () => undefined;
    },
    async () => {
      reads++;
      return await result.promise;
    },
    (bytes) => {
      saved.push(bytes);
    },
  );
  const a = visit.offer(matter, doc, name);
  const b = visit.offer(matter, doc, name);
  expect(reads).toBe(1);
  result.resolve({ status: "unavailable" });
  expect(await Promise.all([a, b])).toEqual([true, true]);
  expect(notices).toBe(1);
  expect(saved).toEqual([doc]);
});

test("an unanswered inspection notice does not block the next question or survive a switch", async () => {
  const saved: Blob[] = [];
  const notice = Promise.withResolvers<(save: boolean) => void>();
  const prompt = Promise.withResolvers<DownloadQuestion>();
  let dismissed = false;
  const visit = createDownloadVisit(
    (question) => {
      if (question) {
        prompt.resolve(question);
      }
    },
    (_file, answer) => {
      notice.resolve(answer);
      return () => {
        dismissed = true;
      };
    },
    async (blob) => (blob === doc ? { status: "unavailable" } : changed),
    (blob) => {
      saved.push(blob);
    },
  );
  const first = visit.offer(matter, doc, name);
  const oldAnswer = await notice.promise;
  const other = new Blob(["second"]);
  const second = visit.offer(matter, other, "Second.docx");
  const question = await prompt.promise;
  expect(question.batchName).toBeNull();
  question.answer(true);
  expect(await second).toBe(true);
  expect(saved).toEqual([other]);
  visit.close();
  oldAnswer(true);
  expect(await first).toBe(false);
  expect(dismissed).toBe(true);
  expect(saved).toEqual([other]);
});

test("a waiting report names both files without opening two questions", async () => {
  const { visit, ask, prompts, saved } = setup();
  const a = visit.offer(matter, doc, name);
  const first = await ask();
  expect(first.batchName).toBeNull();
  const b = visit.offer({ kind: "report", id: "r" }, doc, "Report.docx");
  const named = await ask();
  expect(named.batchName).toBe(name);
  expect(named.answer).toBe(first.answer);
  expect(named.id).toBe(first.id);
  expect(prompts).toHaveLength(2);
  named.answer(false);
  expect(await a).toBe(false);
  const report = await ask();
  expect(report.batchName).toBe("Report.docx");
  expect(report.id).not.toBe(named.id);
  report.answer(true);
  expect(await b).toBe(true);
  expect(saved).toEqual([doc]);
});

test("a slower inspection of the same bytes joins the decision even after the first save", async () => {
  const delayed = Promise.withResolvers<DownloadReport>();
  const saved: Blob[] = [];
  const visit = createDownloadVisit(
    (q) => q?.answer(true),
    () => () => undefined,
    async (blob) => (blob === doc ? changed : await delayed.promise),
    (bytes) => {
      saved.push(bytes);
    },
  );
  const first = visit.offer(matter, doc, name);
  const second = visit.offer(matter, doc.slice(), name);
  expect(await first).toBe(true);
  delayed.resolve(changed);
  expect(await second).toBe(true);
  expect(saved).toEqual([doc]);
});

test("a non-Word export cannot save DOCX by name or by content type", () => {
  expect(() => downloadFile(doc, name, "non-word")).toThrow(
    "Word files require prepareDownload",
  );
  const typed = new Blob(["test"], {
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  expect(() => downloadFile(typed, "export", "non-word")).toThrow(
    "Word files require prepareDownload",
  );
});

test("dismissing a failed prompt's notice releases the same file for a fresh decision", async () => {
  const prompt = Promise.withResolvers<DownloadQuestion>();
  let next = prompt;
  const notice = Promise.withResolvers<(yes: boolean) => void>();
  const saved: Blob[] = [];
  const visit = createDownloadVisit(
    (question) => {
      if (question) {
        next.resolve(question);
      }
    },
    (_file, answer) => {
      notice.resolve(answer);
      return () => undefined;
    },
    async () => changed,
    (bytes) => {
      saved.push(bytes);
    },
  );
  const first = visit.offer(matter, doc, name);
  (await prompt.promise).answer("unavailable");
  expect(await first).toBe(false);
  const close = await notice.promise;
  close(false);
  next = Promise.withResolvers<DownloadQuestion>();
  const second = visit.offer(matter, doc, name);
  const question = await next.promise;
  close(true);
  expect(saved).toEqual([]);
  question.answer(true);
  expect(await second).toBe(true);
  expect(saved).toEqual([doc]);
  visit.close();
});

test("retry retires only the fallback notice for the same file and bytes before the new question", async () => {
  let next = Promise.withResolvers<DownloadQuestion>();
  const saved: Blob[] = [];
  const notices: { answer: (yes: boolean) => void; closed: boolean }[] = [];
  const visit = createDownloadVisit(
    (question) => {
      if (question) {
        next.resolve(question);
      }
    },
    (_file, answer) => {
      const entry = { answer, closed: false };
      notices.push(entry);
      return () => {
        entry.closed = true;
      };
    },
    async (bytes) => ({ ...changed, digest: await bytes.text() }),
    (bytes) => {
      saved.push(bytes);
    },
  );
  const ask = async (
    fieldId: string,
    text: string,
    decision: false | "unavailable",
  ) => {
    const result = visit.offer({ ...matter, fieldId }, new Blob([text]), name);
    (await next.promise).answer(decision);
    next = Promise.withResolvers<DownloadQuestion>();
    expect(await result).toBe(false);
  };
  await ask("a", "first", "unavailable");
  await ask("b", "first", "unavailable");
  await ask("a", "second", "unavailable");
  await ask("a", "first", false);
  notices[0]?.answer(true);
  expect(saved).toEqual([]);
  expect(notices.map((n) => n.closed)).toEqual([true, false, false]);
  visit.close();
});
