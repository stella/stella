import { Fragment, useState, useSyncExternalStore } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  DESKTOP_DICTATION_CLEANUP_STYLES,
  DESKTOP_DICTATION_DEFAULT_CLEANUP_STYLE,
  DESKTOP_DICTATION_TRANSLATION_LANGUAGES,
} from "@stll/api-contract/desktop-dictation-cleanup";
import type {
  DesktopDictationCleanupStyle,
  DesktopDictationTranslationLanguage,
} from "@stll/api-contract/desktop-dictation-cleanup";
import { MarkdownHybridEditor } from "@stll/markdown-editor";
import {
  nextCleanupPart,
  parseCleanedMarkdown,
} from "@stll/transcript/cleanup";
import type { CleanedBlock, CleanedRun } from "@stll/transcript/cleanup";
import { editsOf } from "@stll/transcript/corrections";
import { Button } from "@stll/ui/button";
import { CopyButton } from "@stll/ui/copy-button";
import { DocumentMark } from "@stll/ui/document-mark";
import { useExternalSyncEffect, useKeyedState } from "@stll/ui/effects";
import {
  ChevronDownIcon,
  FileTextIcon,
  InfoIcon,
  SaveIcon,
  SlidersHorizontalIcon,
} from "@stll/ui/icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";
import { Skeleton } from "@stll/ui/skeleton";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { cleanedSource } from "./cleaned-edits";
import type { CleanedEdits } from "./cleaned-edits";
import type { HistoryTranscript } from "./transcribe-history";
import type { Paragraph } from "./transcribe-logic";

/** The longest part one cleanup request carries, in characters; the API
 *  contract's recording cleanup limit. */
const MAX_PART_CHARACTERS = 12_000;

type CleanedPart = { instructions: string[]; markdown: string };

type PartState = {
  from: number;
  to: number;
  text: string;
  status: "running" | "done" | "failed";
  result: CleanedPart | null;
};

export type CleanupForm = {
  style: DesktopDictationCleanupStyle;
  translateTo: DesktopDictationTranslationLanguage | null;
};

const DEFAULT_CLEANUP_FORM: CleanupForm = {
  style: DESKTOP_DICTATION_DEFAULT_CLEANUP_STYLE,
  translateTo: null,
};

export type RecordingCleanup = {
  parts: readonly PartState[];
  instructions: string[];
  markdown: string;
  running: boolean;
  /** Each part's blocks, read separately so a list in one part never
   *  continues another's numbering. */
  blocks: CleanedBlock[];
  /** A part is being cleaned up; Try again waits for it. */
  busy: boolean;
  failed: number;
  /** Cleans a failed part up again; `null` where no part can run again. */
  retry: ((index: number) => void) | null;
  /** Whether cleanup runs: on its own, or once the speaker asked. */
  started: boolean;
  start: () => void;
  /** Current cleanup style and target translation language. */
  form: CleanupForm;
  /** Re-runs cleanup in a different style or target language; `null` on past
   *  history entries whose recording is no longer held. */
  setForm: ((next: CleanupForm) => void) | null;
};

const isCleanedPart = (value: unknown): value is CleanedPart =>
  typeof value === "object" &&
  value !== null &&
  "markdown" in value &&
  typeof value.markdown === "string" &&
  "instructions" in value &&
  Array.isArray(value.instructions) &&
  value.instructions.every((line: unknown) => typeof line === "string");

const requestCleanup = async (
  job: number,
  transcript: string,
  previousText: string | null,
  form: CleanupForm,
): Promise<CleanedPart | null> => {
  const result = await Result.tryPromise(async () =>
    invoke<unknown>("transcribe_clean_up", {
      request: {
        job,
        transcript,
        previousText,
        ...(form.style === DESKTOP_DICTATION_DEFAULT_CLEANUP_STYLE
          ? {}
          : { style: form.style }),
        ...(form.translateTo === null ? {} : { translateTo: form.translateTo }),
      },
    }),
  );
  // An answer with neither text nor instructions lost the part: it is
  // shown as transcribed, with Try again.
  return Result.isOk(result) &&
    isCleanedPart(result.value) &&
    (result.value.markdown.trim() !== "" ||
      result.value.instructions.length > 0)
    ? result.value
    : null;
};

/**
 * Cleans up a recording's transcript part by part (the screen that uses it
 * is keyed by the job, so a new recording starts afresh), in order, as soon as
 * each part is transcribed: the window shows cleaned text while the rest
 * is still being transcribed. Each part goes with the cleaned text before
 * it, so sentences and lists continue. A part that fails is shown as
 * transcribed and can be tried again.
 */
export const useRecordingCleanup = ({
  job,
  paragraphs,
  finished,
  autoStart,
}: {
  job: number;
  paragraphs: readonly Paragraph[];
  finished: boolean;
  autoStart: boolean;
}): RecordingCleanup => {
  const [runner] = useKeyedState(job, () =>
    createCleanupRunner({ job, autoStart }),
  );
  const { parts, started, form } = useSyncExternalStore(
    runner.subscribe,
    runner.getSnapshot,
  );
  // The transcript so far goes to the runner, which sends the next part once
  // it is ready and nothing else is running.
  useExternalSyncEffect(
    () => runner.attach({ paragraphs, finished }),
    [finished, paragraphs, runner],
  );

  const done = parts.flatMap((part) =>
    part.result === null ? [] : [part.result],
  );
  return {
    parts,
    instructions: [...new Set(done.flatMap((part) => part.instructions))],
    markdown: parts
      .map((part) => part.result?.markdown ?? part.text)
      .join("\n\n"),
    running:
      started &&
      (parts.some((part) => part.status === "running") ||
        !finished ||
        nextCleanupPart({
          paragraphs,
          from: parts.at(-1)?.to ?? 0,
          finished,
          first: parts.length === 0,
          maxCharacters: MAX_PART_CHARACTERS,
        }) !== null),
    blocks: parts.flatMap(partBlocks),
    busy: parts.some((part) => part.status === "running"),
    failed: parts.filter((part) => part.status === "failed").length,
    retry: runner.retry,
    started,
    start: runner.start,
    form,
    setForm: runner.setForm,
  };
};

const NOTHING_TO_RUN = () => undefined;

/** Each part is read on its own, so a list in one part never continues
 *  another's numbering; a part not cleaned up shows its transcript text. */
const partBlocks = (part: PartState): CleanedBlock[] =>
  part.result === null
    ? part.text.split("\n\n").map((text) => ({
        kind: "paragraph" as const,
        inline: [{ text, bold: false, italic: false }],
      }))
    : parseCleanedMarkdown(part.result.markdown);

/** The cleaned-up text part by part, as the history keeps it. */
export const cleanedParts = (cleanup: RecordingCleanup) =>
  cleanup.parts.map((part) => ({
    markdown: part.result?.markdown ?? part.text,
    cleaned: part.result !== null,
  }));

/**
 * A kept transcript's cleanup, read back from the history part by part, as
 * it was shown, or not started where none was kept. It runs nothing:
 * cleanup asks native code for the recording the window holds, which a
 * past transcript no longer is.
 */
export const storedCleanup = (
  cleaned: HistoryTranscript["cleaned"],
): RecordingCleanup => {
  const instructions = cleaned === null ? [] : [...cleaned.instructions];
  const parts: PartState[] = (cleaned?.parts ?? []).map((part, index) => ({
    // Kept parts are told apart by their place; their paragraphs are not
    // read again.
    from: index,
    to: index + 1,
    text: part.markdown,
    status: part.cleaned ? "done" : "failed",
    result: part.cleaned ? { instructions, markdown: part.markdown } : null,
  }));
  return {
    parts,
    instructions,
    markdown: cleaned?.markdown ?? "",
    running: false,
    blocks: parts.flatMap(partBlocks),
    busy: false,
    failed: parts.filter((part) => part.status === "failed").length,
    // A past transcript's recording is no longer held, so no part runs
    // again.
    retry: null,
    started: cleaned !== null,
    start: NOTHING_TO_RUN,
    form: DEFAULT_CLEANUP_FORM,
    setForm: null,
  };
};

type CleanupInput = { paragraphs: readonly Paragraph[]; finished: boolean };

type CleanupState = {
  parts: readonly PartState[];
  started: boolean;
  form: CleanupForm;
};

type CleanupRunner = {
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => CleanupState;
  /** Takes the transcript so far and sends what is ready; the returned
   *  function stops sending (an answer still in flight is kept). */
  attach: (input: CleanupInput) => () => void;
  retry: (index: number) => void;
  start: () => void;
  setForm: (next: CleanupForm) => void;
};

/**
 * The cleanup queue, outside React: one request at a time, and the next
 * part goes as soon as an answer lands or more transcript arrives, so
 * nothing has to watch the parts it writes to send the next one.
 */
export const createCleanupRunner = ({
  job,
  autoStart,
  clean = requestCleanup,
}: {
  job: number;
  autoStart: boolean;
  clean?: typeof requestCleanup;
}): CleanupRunner => {
  let state: CleanupState = {
    parts: [],
    started: autoStart,
    form: DEFAULT_CLEANUP_FORM,
  };
  let input: CleanupInput = { paragraphs: [], finished: false };
  let attached = false;
  let generation = 0;
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setParts = (
    update: (parts: readonly PartState[]) => PartState[],
  ): void => {
    state = { ...state, parts: update(state.parts) };
    notify();
  };

  const send = async ({
    index,
    text,
    previous,
    form,
    runGeneration,
  }: {
    index: number;
    text: string;
    previous: string | null;
    form: CleanupForm;
    runGeneration: number;
  }): Promise<void> => {
    // A request that throws counts as a lost part: shown as transcribed,
    // with Try again, never left running.
    const result = await Result.tryPromise(async () =>
      clean(job, text, previous, form),
    );
    if (runGeneration !== generation) {
      return;
    }
    const answer = Result.isOk(result) ? result.value : null;
    setParts((parts) =>
      parts.map((entry, at) =>
        at === index
          ? {
              ...entry,
              status: answer === null ? "failed" : "done",
              result: answer,
            }
          : entry,
      ),
    );
    sendNext();
  };

  // Sends the next ready part unless a part is running, cleanup has not
  // started, or nothing is attached.
  const sendNext = (): void => {
    const { parts, started, form } = state;
    if (
      !attached ||
      !started ||
      parts.some((part) => part.status === "running")
    ) {
      return;
    }
    const part = nextCleanupPart({
      paragraphs: input.paragraphs,
      from: parts.at(-1)?.to ?? 0,
      finished: input.finished,
      first: parts.length === 0,
      maxCharacters: MAX_PART_CHARACTERS,
    });
    if (part === null) {
      return;
    }
    const index = parts.length;
    const previous = previousMarkdown(parts, index);
    setParts((current) => [
      ...current,
      { ...part, status: "running", result: null },
    ]);
    void send({
      index,
      text: part.text,
      previous,
      form,
      runGeneration: generation,
    });
  };

  return {
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
    getSnapshot: () => state,
    attach: (next) => {
      input = next;
      attached = true;
      sendNext();
      return () => {
        attached = false;
      };
    },
    retry: (index) => {
      const { parts, form } = state;
      const part = parts[index];
      // One request at a time: a retry waits until the running part ends.
      if (
        part?.status !== "failed" ||
        parts.some((entry) => entry.status === "running")
      ) {
        return;
      }
      const previous = previousMarkdown(parts, index);
      setParts((current) =>
        current.map((entry, at) =>
          at === index ? { ...entry, status: "running" } : entry,
        ),
      );
      void send({
        index,
        text: part.text,
        previous,
        form,
        runGeneration: generation,
      });
    },
    start: () => {
      if (state.started) {
        return;
      }
      state = { ...state, started: true };
      notify();
      sendNext();
    },
    setForm: (next) => {
      if (
        state.started &&
        state.form.style === next.style &&
        state.form.translateTo === next.translateTo
      ) {
        return;
      }
      generation += 1;
      state = { parts: [], started: true, form: next };
      notify();
      sendNext();
    },
  };
};

/** The cleaned text before part `index`, for the next part to continue. */
const previousMarkdown = (
  parts: readonly PartState[],
  index: number,
): string | null => parts[index - 1]?.result?.markdown ?? null;

export type CleanedEditing = {
  /** The text Copy, Save as and the Word document take. */
  markdown: string;
  blocks: readonly CleanedBlock[];
  /** The speaker changed the AI text. */
  edited: boolean;
  /** Every part is cleaned up or has failed, so no new part can land on
   *  an edit. */
  editable: boolean;
  /** Changes when the editor must start again from `markdown`. */
  revision: number;
  change: (markdown: string) => void;
  /** Brings the AI text back. */
  discard: () => void;
};

/**
 * The speaker's edits to the cleaned-up text, held for as long as the
 * window shows this transcript (the screen is keyed by it); the window
 * keeps them in the transcript history. `edited` is the text as edited
 * when the transcript was opened again. Once edited, the edited text is
 * what every copy and save takes.
 */
export const useCleanedEditing = (
  cleanup: RecordingCleanup,
  edited: string | null = null,
): CleanedEditing => {
  const [edits, setEdits] = useState<CleanedEdits | null>(() =>
    edited === null ? null : { base: cleanup.markdown, markdown: edited },
  );
  const [revision, setRevision] = useState(0);
  const source = cleanedSource(cleanup.markdown, edits);
  return {
    ...source,
    // Untouched, each part keeps its own reading, so a list in one part
    // never continues another's numbering; edited, the text is one document.
    blocks: source.edited
      ? parseCleanedMarkdown(source.markdown)
      : cleanup.blocks,
    editable: cleanup.started && !cleanup.running && cleanup.parts.length > 0,
    revision,
    change: (markdown) => {
      setEdits({ base: cleanup.markdown, markdown });
    },
    discard: () => {
      setEdits(null);
      setRevision((current) => current + 1);
    },
  };
};

/** A dictation carries no images, so the cleaned-up text loads none and its
 *  content can never make the window fetch anything. */
const NO_IMAGES = () => false;

/** The window has no browser to open a link in, so a link stays text. */
const LINKS_STAY_TEXT = () => undefined;

const InlineRuns = ({ inline }: { inline: readonly CleanedRun[] }) =>
  inline.map((run, index) => {
    const key = `${index}:${run.text.length}`;
    const text = run.italic ? <em>{run.text}</em> : run.text;
    return run.bold ? (
      <strong className="font-semibold" key={key}>
        {text}
      </strong>
    ) : (
      <Fragment key={key}>{text}</Fragment>
    );
  });

/** The window's own title is h1 and each pane's is h2, so the cleaned
 *  text's headings start at h3. */
const HEADING_TAGS = { 1: "h3", 2: "h4", 3: "h5" } as const;

const HEADING_CLASSES = {
  1: "mt-2 text-lg font-semibold",
  2: "mt-2 text-base font-semibold",
  3: "mt-1 text-sm font-semibold",
} as const;

const CleanedBlocks = ({ blocks }: { blocks: readonly CleanedBlock[] }) =>
  blocks.map((block, index) => {
    const key = `${block.kind}:${index}`;
    switch (block.kind) {
      case "heading": {
        const Heading = HEADING_TAGS[block.level];
        return (
          <Heading className={HEADING_CLASSES[block.level]} key={key}>
            <InlineRuns inline={block.inline} />
          </Heading>
        );
      }
      case "paragraph":
        return (
          <p className="text-sm leading-relaxed text-pretty" key={key}>
            <InlineRuns inline={block.inline} />
          </p>
        );
      case "list": {
        const List = block.ordered ? "ol" : "ul";
        return (
          <List
            {...(block.ordered && block.start !== 1
              ? { start: block.start }
              : {})}
            className={
              block.ordered
                ? "flex list-decimal flex-col gap-0.5 ps-5 text-sm leading-relaxed"
                : "flex list-disc flex-col gap-0.5 ps-5 text-sm leading-relaxed"
            }
            key={key}
          >
            {block.items.map((item, at) => {
              const itemKey = `${at}:${item.map((run) => run.text).join("")}`;
              return (
                <li key={itemKey}>
                  <InlineRuns inline={item} />
                </li>
              );
            })}
          </List>
        );
      }
      default:
        return null;
    }
  });

const Pending = () => (
  <div aria-hidden="true" className="flex flex-col gap-2 pt-1">
    <Skeleton className="h-2.5 w-11/12 rounded-full" />
    <Skeleton className="h-2.5 w-4/5 rounded-full" />
    <Skeleton className="h-2.5 w-1/2 rounded-full" />
  </div>
);

/** A part cleanup could not do: why, Try again, and its text as
 *  transcribed (only its start while the whole text is in the editor). */
const FailedPart = ({
  cleanup,
  index,
  text,
  excerpt,
}: {
  cleanup: RecordingCleanup;
  index: number;
  text: string;
  excerpt: boolean;
}) => {
  const t = useTranslations("transcribe.cleaned");
  const tRoot = useTranslations("transcribe");
  const textClassName =
    "text-foreground-strong-muted text-sm leading-relaxed text-pretty";
  return (
    <div className="bg-muted flex flex-col gap-2 rounded-lg px-3 py-2.5">
      <div className="text-muted-foreground flex items-start gap-1.5 text-xs">
        <InfoIcon aria-hidden="true" className="mt-px size-3.5 shrink-0" />
        <p className="flex-1 text-pretty">{t("partFailed")}</p>
        {cleanup.retry === null ? null : (
          <Button
            disabled={cleanup.busy}
            disabledReason={t("running")}
            onClick={() => cleanup.retry?.(index)}
            size="xs"
            variant="ghost"
          >
            {tRoot("retry")}
          </Button>
        )}
      </div>
      {excerpt ? (
        <TruncatedText className={textClassName} lines={2} render={<p />}>
          {text}
        </TruncatedText>
      ) : (
        <p className={cn(textClassName, "whitespace-pre-line")}>{text}</p>
      )}
    </div>
  );
};

type FixCandidate = { from: string; to: string };

type FixSaveState =
  | { status: "idle" }
  | { status: "saving"; key: string }
  | { status: "failed"; key: string };

type ComputedCandidates = {
  base: string;
  edited: string;
  items: readonly FixCandidate[];
};

const FIX_SUGGESTION_DEBOUNCE_MS = 500;
const LINE_BREAK = /\r?\n/u;

const fixKey = ({ from, to }: FixCandidate) => `${from}\u0000${to}`;

const nonEmptyLines = (text: string) =>
  text.split(LINE_BREAK).filter((line) => line.trim().length > 0);

const detectCorrections = (
  base: string,
  edited: string,
): readonly FixCandidate[] => {
  if (base === edited || base.length === 0 || edited.length === 0) {
    return [];
  }
  const baseBlocks = nonEmptyLines(base);
  const editedBlocks = nonEmptyLines(edited);
  if (baseBlocks.length > 1 && baseBlocks.length === editedBlocks.length) {
    const unmatchedBase = new Set<string>();
    const unmatchedEdited = new Set<string>();
    const diffs: (readonly [string, string])[] = [];
    for (const [index, before] of baseBlocks.entries()) {
      const after = editedBlocks.at(index);
      if (after === undefined || before === after) {
        continue;
      }
      unmatchedBase.add(before);
      unmatchedEdited.add(after);
      diffs.push([before, after]);
    }
    const seen = new Set<string>();
    const results: FixCandidate[] = [];
    for (const [before, after] of diffs) {
      if (unmatchedEdited.has(before) || unmatchedBase.has(after)) {
        continue;
      }
      for (const candidate of editsOf(
        { text: before, start: 0, end: before.length },
        after,
      ).corrections) {
        const key = fixKey(candidate);
        if (!seen.has(key)) {
          seen.add(key);
          results.push(candidate);
        }
      }
    }
    return results;
  }
  return editsOf({ text: base, start: 0, end: base.length }, edited)
    .corrections;
};

const FixSuggestionBar = ({
  base,
  edited,
}: {
  base: string;
  edited: string;
}) => {
  const t = useTranslations("transcribe.cleaned");
  const tFix = useTranslations("dictation.fixPanel");
  const tNotice = useTranslations("dictation.notice");
  const [computed, setComputed] = useState<ComputedCandidates>({
    base: "",
    edited: "",
    items: [],
  });
  const [handled, setHandled] = useState<ReadonlySet<string>>(() => new Set());
  const [saveState, setSaveState] = useState<FixSaveState>({ status: "idle" });

  useExternalSyncEffect(() => {
    const timer = globalThis.setTimeout(() => {
      setComputed({
        base,
        edited,
        items: detectCorrections(base, edited),
      });
    }, FIX_SUGGESTION_DEBOUNCE_MS);
    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [base, edited]);

  const fresh = computed.base === base && computed.edited === edited;
  const current = fresh
    ? (computed.items.find((candidate) => !handled.has(fixKey(candidate))) ??
      null)
    : null;
  if (current === null) {
    return null;
  }
  const currentKey = fixKey(current);
  const isSaving =
    saveState.status === "saving" && saveState.key === currentKey;
  const hasFailed =
    saveState.status === "failed" && saveState.key === currentKey;

  const markHandled = (candidate: FixCandidate) => {
    setHandled((previous) => {
      const next = new Set(previous);
      next.add(fixKey(candidate));
      return next;
    });
  };

  const saveFix = async (candidate: FixCandidate) => {
    const key = fixKey(candidate);
    setSaveState({ status: "saving", key });
    const result = await Result.tryPromise(async () =>
      invoke("transcribe_teach_fix", {
        from: candidate.from,
        to: candidate.to,
      }),
    );
    if (Result.isError(result)) {
      setSaveState((previous) =>
        previous.status === "saving" && previous.key === key
          ? { status: "failed", key }
          : previous,
      );
      return;
    }
    setSaveState((previous) =>
      previous.status === "saving" && previous.key === key
        ? { status: "idle" }
        : previous,
    );
    markHandled(candidate);
  };

  return (
    <div
      className="bg-muted border-border flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
      role="status"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-foreground-strong-muted">
          {t("rememberFix", { from: current.from, to: current.to })}
        </span>
        {hasFailed ? (
          <span className="text-destructive">{t("rememberFailed")}</span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          disabled={isSaving}
          disabledReason={tFix("saving")}
          onClick={() => {
            void saveFix(current);
          }}
          size="xs"
          variant="default"
        >
          {tFix("save")}
        </Button>
        <Button
          disabled={isSaving}
          disabledReason={tFix("saving")}
          onClick={() => {
            setSaveState({ status: "idle" });
            markHandled(current);
          }}
          size="xs"
          variant="ghost"
        >
          {tNotice("dismiss")}
        </Button>
      </div>
    </div>
  );
};

/** The cleaned-up text: the dictation's instructions apart, then each part
 *  as formatted text, as transcribed where cleanup failed, or pending. Once
 *  every part is done, the text opens for editing; a failed part can be
 *  tried again until the first edit. */
export const CleanedText = ({
  cleanup,
  editing,
  transcribing,
}: {
  cleanup: RecordingCleanup;
  editing: CleanedEditing;
  transcribing: boolean;
}) => {
  const t = useTranslations("transcribe.cleaned");
  const { parts, instructions } = cleanup;
  return (
    <div className="flex max-w-xl flex-col gap-3">
      {instructions.length > 0 ? (
        <div className="border-border flex flex-col gap-1 rounded-lg border border-dashed px-3 py-2.5">
          <p className="text-muted-foreground text-2xs font-semibold">
            {t("instructionsTitle")}
          </p>
          {instructions.map((line) => (
            <p
              className="text-foreground-strong-muted text-sm text-pretty"
              key={line}
            >
              {line}
            </p>
          ))}
        </div>
      ) : null}
      {editing.editable ? (
        <>
          {editing.edited ? (
            <FixSuggestionBar
              base={cleanup.markdown}
              edited={editing.markdown}
            />
          ) : (
            parts.map((part, index) =>
              part.status === "failed" || part.result === null ? (
                <FailedPart
                  cleanup={cleanup}
                  excerpt
                  index={index}
                  key={`${part.from}:${part.to}`}
                  text={part.text}
                />
              ) : null,
            )
          )}
          <MarkdownHybridEditor
            allowsImageSource={NO_IMAGES}
            // Copy and Save as read the text the moment they are pressed.
            changeEmission="immediate"
            fallback={<CleanedBlocks blocks={editing.blocks} />}
            label={t("editorLabel")}
            markdown={editing.markdown}
            onMarkdownChange={editing.change}
            onOpenLink={LINKS_STAY_TEXT}
            key={editing.revision}
          />
        </>
      ) : (
        parts.map((part, index) => {
          const key = `${part.from}:${part.to}`;
          if (part.status === "running") {
            return <Pending key={key} />;
          }
          if (part.status === "failed" || part.result === null) {
            return (
              <FailedPart
                cleanup={cleanup}
                excerpt={false}
                index={index}
                key={key}
                text={part.text}
              />
            );
          }
          return (
            <Fragment key={key}>
              <CleanedBlocks
                blocks={parseCleanedMarkdown(part.result.markdown)}
              />
            </Fragment>
          );
        })
      )}
      {transcribing && !parts.some((part) => part.status === "running") ? (
        <Pending />
      ) : null}
    </div>
  );
};

/** A recording transcribed on this computer with AI cleanup off: its text
 *  goes to the organization's AI model only when the speaker asks. */
export const CleanupOffer = ({ onStart }: { onStart: () => void }) => {
  const t = useTranslations("transcribe.cleaned");
  return (
    <div className="flex max-w-md flex-col items-start gap-3 pt-2">
      <p className="text-sm font-semibold">{t("offerTitle")}</p>
      <p className="text-muted-foreground text-xs text-pretty">
        {t("offerDescription")}
      </p>
      <Button onClick={onStart} size="sm" variant="outline">
        {t("offerStart")}
      </Button>
    </div>
  );
};

type CopyFormat = "formatted" | "plain";

const COPY_FORMAT_KEY = "stella.transcribe.copyFormat";

/** Stores the copy format; without storage the choice lasts only while
 *  the window is open. */
const rememberCopyFormat = (next: CopyFormat): boolean =>
  Result.isOk(
    Result.try(() => {
      localStorage.setItem(COPY_FORMAT_KEY, next);
    }),
  );

/** The copy format the user chose last; formatted by default. */
export const useCopyFormat = (): [CopyFormat, (next: CopyFormat) => void] => {
  const [format, setFormat] = useState<CopyFormat>(() => {
    // Storage can be unavailable; formatted is then the choice.
    const stored = Result.try(() => localStorage.getItem(COPY_FORMAT_KEY));
    return Result.isOk(stored) && stored.value === "plain"
      ? "plain"
      : "formatted";
  });
  const choose = (next: CopyFormat) => {
    setFormat(next);
    rememberCopyFormat(next);
  };
  return [format, choose];
};

/** The file a save writes, which picks the icon beside its label. */
type SaveFileKind = "docx" | "text";

export type SaveOption = {
  id: string;
  file: SaveFileKind;
  label: string;
  onSave: () => void;
};

/** A Word document shows Word's own mark, as files do on the web. */
const SaveFileIcon = ({ file }: { file: SaveFileKind }) =>
  file === "docx" ? (
    <DocumentMark className="size-4" kind="word" />
  ) : (
    <FileTextIcon aria-hidden="true" className="text-muted-foreground" />
  );

/** Copy (in the remembered format, with a menu to change it) and Save as,
 *  for one pane. */
export const PaneActions = ({
  disabledReason,
  copyFormat,
  onCopyFormatChange,
  onCopy,
  saveOptions,
}: {
  disabledReason: string | undefined;
  copyFormat: CopyFormat;
  onCopyFormatChange: (next: CopyFormat) => void;
  onCopy: (format: CopyFormat) => Promise<boolean>;
  saveOptions: readonly SaveOption[];
}) => {
  const t = useTranslations("transcribe");
  const disabled = disabledReason !== undefined;
  return (
    <div className="flex items-center gap-1.5">
      <div className="flex items-center">
        <CopyButton
          copiedLabel={t("result.copied")}
          labelClassName="max-lg:sr-only"
          tooltip={t("result.copy")}
          disabled={disabled}
          disabledReason={disabledReason}
          label={t("result.copy")}
          onCopy={async () => await onCopy(copyFormat)}
          size="xs"
          variant="ghost"
        />
        <Menu>
          <MenuTrigger
            aria-label={t("copyMenu.label")}
            disabled={disabled}
            render={
              <Button
                disabledReason={disabledReason}
                size="icon-xs"
                variant="ghost"
              />
            }
          >
            <ChevronDownIcon
              aria-hidden="true"
              className="text-muted-foreground"
            />
          </MenuTrigger>
          <MenuPopup align="end" className="w-60">
            <MenuRadioGroup value={copyFormat}>
              <MenuRadioItem
                closeOnClick
                onClick={() => onCopyFormatChange("formatted")}
                value="formatted"
              >
                {t("copyMenu.formatted")}
              </MenuRadioItem>
              <MenuRadioItem
                closeOnClick
                onClick={() => onCopyFormatChange("plain")}
                value="plain"
              >
                {t("copyMenu.plain")}
              </MenuRadioItem>
            </MenuRadioGroup>
            <MenuSeparator />
            <p className="text-muted-foreground px-2 py-1 text-xs text-pretty">
              {t("copyMenu.hint")}
            </p>
          </MenuPopup>
        </Menu>
      </div>
      <Menu>
        <MenuTrigger
          disabled={disabled}
          render={
            <Button
              disabledReason={disabledReason}
              tooltip={t("result.saveAs")}
              size="xs"
              variant="outline"
            />
          }
        >
          <SaveIcon aria-hidden="true" className="lg:hidden" />
          <span className="max-lg:sr-only">{t("result.saveAs")}</span>
          <ChevronDownIcon
            aria-hidden="true"
            className="text-muted-foreground max-lg:hidden"
          />
        </MenuTrigger>
        <MenuPopup align="end" className="w-64">
          {saveOptions.map((option) => (
            <MenuItem key={option.id} onClick={option.onSave}>
              <SaveFileIcon file={option.file} />
              {option.label}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    </div>
  );
};

const NO_TRANSLATION = "off";

const isCleanupStyle = (value: string): value is DesktopDictationCleanupStyle =>
  DESKTOP_DICTATION_CLEANUP_STYLES.some((style) => style === value);

const isTranslationLanguage = (
  value: string,
): value is DesktopDictationTranslationLanguage =>
  DESKTOP_DICTATION_TRANSLATION_LANGUAGES.some((tag) => tag === value);

const languageAutonym = (tag: DesktopDictationTranslationLanguage): string =>
  Result.try(() =>
    new Intl.DisplayNames([tag], { type: "language" }).of(tag),
  ).unwrapOr(undefined) ?? tag;

/** Style / tone and optional target language switcher for the Cleaned up pane. */
export const CleanupStyleMenu = ({
  form,
  disabledReason,
  onChange,
}: {
  form: CleanupForm;
  disabledReason: string | undefined;
  onChange: (next: CleanupForm) => void;
}) => {
  const tStyle = useTranslations("dictation.cleanupStyle");
  const tTranslate = useTranslations("dictation.translateTo");
  const currentLabel =
    form.translateTo === null
      ? tStyle(`${form.style}.title`)
      : `${tStyle(`${form.style}.title`)} · ${form.translateTo.toUpperCase()}`;

  return (
    <Menu>
      <MenuTrigger
        disabled={disabledReason !== undefined}
        render={
          <Button
            aria-label={tStyle("title")}
            tooltip={currentLabel}
            disabledReason={disabledReason}
            size="xs"
            variant="outline"
          />
        }
      >
        <SlidersHorizontalIcon aria-hidden="true" className="lg:hidden" />
        <span className="max-lg:sr-only">{currentLabel}</span>
        <ChevronDownIcon
          aria-hidden="true"
          className="text-muted-foreground max-lg:hidden"
        />
      </MenuTrigger>
      <MenuPopup align="end" className="w-60">
        <MenuGroup>
          <MenuGroupLabel>{tStyle("title")}</MenuGroupLabel>
          <MenuRadioGroup
            onValueChange={(value) => {
              if (typeof value === "string" && isCleanupStyle(value)) {
                onChange({ ...form, style: value });
              }
            }}
            value={form.style}
          >
            {DESKTOP_DICTATION_CLEANUP_STYLES.map((style) => (
              <MenuRadioItem key={style} value={style}>
                {tStyle(`${style}.title`)}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuSeparator />
        <MenuSub>
          <MenuSubTrigger>{tTranslate("title")}</MenuSubTrigger>
          <MenuSubPopup className="max-h-72 w-48">
            <MenuRadioGroup
              onValueChange={(value) => {
                onChange({
                  ...form,
                  translateTo:
                    typeof value === "string" && isTranslationLanguage(value)
                      ? value
                      : null,
                });
              }}
              value={form.translateTo ?? NO_TRANSLATION}
            >
              <MenuRadioItem value={NO_TRANSLATION}>
                {tTranslate("off")}
              </MenuRadioItem>
              {DESKTOP_DICTATION_TRANSLATION_LANGUAGES.map((tag) => (
                <MenuRadioItem key={tag} value={tag}>
                  {languageAutonym(tag)}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuSubPopup>
        </MenuSub>
      </MenuPopup>
    </Menu>
  );
};
