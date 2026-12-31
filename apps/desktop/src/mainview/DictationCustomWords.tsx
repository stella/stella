import { useId, useRef, useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  type DictationCustomWord,
  dictationTermKey,
  MAX_DICTATION_MISHEARD_FORMS,
  readDictationMisheardForm,
} from "@stll/api-contract/dictation-vocabulary";
import {
  MAX_TRANSCRIPTION_VOCABULARY_TERM_LENGTH,
  MAX_TRANSCRIPTION_VOCABULARY_TERMS,
} from "@stll/api-contract/transcription";
import { withCleanup } from "@stll/concurrency/with-cleanup";
import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { PlusIcon, XIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { SettingsSection } from "@stll/ui/settings";
import { TruncatedText } from "@stll/ui/truncated-text";

import { DictationWordsTransfer } from "./DictationWordsTransfer";

type Problem = "duplicate" | "failed" | "full";

type FormProblem = Problem | "invalid";

/** What a save of the whole list came to; `busy` while another save has
 *  not answered yet, so nothing was sent. */
type SaveOutcome = "saved" | "failed" | "busy";

/**
 * The speaker's custom words: names and terms stella should spell the way
 * they do, each with the forms it is misheard as. The native side keeps
 * them on this computer for the dictation account; stella AI
 * transcription, AI cleanup and the speech model on this computer get the
 * words, and the forms are written as their word after each dictation.
 * Activating a word edits its forms. `onChange` resolves to whether the
 * native side stored the new list.
 */
export const DictationCustomWords = ({
  examples,
  onChange,
  words,
}: {
  /** Ideas for what to add, such as "Your firm's name": picking one asks
   *  for it in the field; nothing is added until the speaker adds it. */
  examples?: { label: string; options: readonly string[] } | undefined;
  onChange: (words: DictationCustomWord[]) => Promise<boolean>;
  words: readonly DictationCustomWord[];
}) => {
  const t = useTranslations("dictation.customWords");
  const [draft, setDraft] = useState("");
  const [asked, setAsked] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const formsId = useId();
  const chips = useRef<HTMLUListElement>(null);
  const full = words.length >= MAX_TRANSCRIPTION_VOCABULARY_TERMS;
  const edited = words.find(({ word }) => word === editing);

  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);

  // One save at a time: each sends the whole list as shown, so a second
  // sent before the first answers would undo the first.
  const save = async (next: DictationCustomWord[]): Promise<SaveOutcome> => {
    if (inFlight.current) {
      return "busy";
    }
    inFlight.current = true;
    setSaving(true);
    const saved = await withCleanup(
      async () => await onChange(next),
      () => {
        inFlight.current = false;
        setSaving(false);
      },
    );
    setProblem(saved ? null : "failed");
    return saved ? "saved" : "failed";
  };

  const add = async () => {
    const word = draft.trim();
    if (word === "") {
      return;
    }
    if (listed(words, word)) {
      setProblem("duplicate");
      return;
    }
    if (full) {
      setProblem("full");
      return;
    }
    const submitted = draft;
    if ((await save([...words, { word, misheard: [] }])) === "saved") {
      // What was typed while the save was out stays.
      setDraft((current) => (current === submitted ? "" : current));
      setAsked(null);
    }
  };

  // The word's editor closes once the word is gone, so a refused or failed
  // removal keeps what was typed in it.
  const remove = async (word: string, button: HTMLButtonElement) => {
    const focused = document.activeElement === button;
    const index = words.findIndex((entry) => entry.word === word);
    const target = index + 1 < words.length ? index + 1 : index - 1;
    const next = chips.current?.querySelector(`[data-word-index="${target}"]`);
    const removed = await save(words.filter((known) => known.word !== word));
    if (removed === "saved") {
      if (
        focused &&
        (document.activeElement === button ||
          (!button.isConnected && document.activeElement === document.body))
      ) {
        if (next instanceof HTMLElement && next.isConnected) {
          next.focus();
        } else {
          field.current?.focus();
        }
      }
      setEditing((current) => (current === word ? null : current));
    }
  };

  const closeForms = (word: string) => {
    setEditing(null);
    const index = words.findIndex((known) => known.word === word);
    const chip = chips.current?.querySelector(`[data-word-index="${index}"]`);
    if (chip instanceof HTMLElement) {
      chip.focus();
    }
  };

  const problemText = (shown: Problem) => {
    switch (shown) {
      case "duplicate":
        return t("duplicate");
      case "full":
        return t("full", { limit: MAX_TRANSCRIPTION_VOCABULARY_TERMS });
      case "failed":
        return t("failed");
      default:
        shown satisfies never;
        return panic("Unhandled custom words problem");
    }
  };

  return (
    <SettingsSection aria-label={t("group")}>
      <DictationWordsTransfer onChange={onChange} words={words} />
      <li className="px-4 py-3">
        {problem !== null && (
          <p className="text-destructive-foreground mb-2 text-xs" role="alert">
            {problemText(problem)}
          </p>
        )}
        <Form
          density="compact"
          layout="inline"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <Input
            aria-describedby="dictation-custom-words-detail"
            aria-label={t("input")}
            autoComplete="off"
            className="min-w-0 flex-1"
            maxLength={MAX_TRANSCRIPTION_VOCABULARY_TERM_LENGTH}
            onChange={(event) => {
              setDraft(event.target.value);
              if (problem !== "failed") {
                setProblem(null);
              }
            }}
            placeholder={asked ?? t("input")}
            ref={field}
            spellCheck={false}
            value={draft}
          />
          {(draft.trim() !== "" || saving) && (
            <Button
              disabled={full}
              disabledReason={full ? problemText("full") : undefined}
              loading={saving}
              type="submit"
              variant="outline"
            >
              {t("add")}
            </Button>
          )}
        </Form>
      </li>
      {examples === undefined || full ? null : (
        <li className="flex flex-wrap items-center gap-1.5 px-4 pb-3">
          <span className="text-muted-foreground me-1 text-xs">
            {examples.label}
          </span>
          {examples.options.map((example) => (
            <Button
              aria-pressed={asked === example}
              key={example}
              onClick={() => {
                setAsked(example);
                field.current?.focus();
              }}
              variant="outline"
            >
              <PlusIcon aria-hidden="true" />
              {example}
            </Button>
          ))}
        </li>
      )}
      {words.length > 0 && (
        <li className="flex flex-col gap-2 px-4 py-3">
          <ul
            aria-label={t("group")}
            className="flex flex-wrap gap-1.5"
            ref={chips}
          >
            {words.map(({ word, misheard }, index) => (
              <li
                className="group/word bg-muted grid max-w-full grid-cols-[minmax(0,1fr)_auto] items-center rounded-lg text-sm"
                key={word}
              >
                <Button
                  aria-controls={editing === word ? formsId : undefined}
                  aria-expanded={editing === word}
                  aria-label={t("misheard.chip", {
                    count: misheard.length,
                    word,
                  })}
                  tooltip={
                    misheard.length > 0
                      ? t("misheard.chip", { count: misheard.length, word })
                      : undefined
                  }
                  className="max-w-full min-w-0 justify-self-start"
                  data-word-index={index}
                  onClick={() => {
                    setEditing(editing === word ? null : word);
                  }}
                  variant="ghost"
                >
                  <TruncatedText
                    className="min-w-0"
                    hint={misheard.length === 0}
                  >
                    {word}
                  </TruncatedText>
                </Button>
                <Button
                  aria-label={t("remove", { word })}
                  tooltip={t("remove", { word })}
                  className="shrink-0 opacity-0 group-focus-within/word:opacity-100 group-hover/word:opacity-100 pointer-coarse:opacity-100"
                  onClick={(event) => {
                    void remove(word, event.currentTarget);
                  }}
                  // The page's controls share one height.
                  size="icon"
                  variant="ghost"
                >
                  <XIcon />
                </Button>
              </li>
            ))}
          </ul>
          {edited === undefined ? null : (
            <MisheardForms
              custom={edited}
              id={formsId}
              key={edited.word}
              onClose={() => {
                closeForms(edited.word);
              }}
              onSave={save}
              saving={saving}
              words={words}
            />
          )}
          {words.length >= MAX_TRANSCRIPTION_VOCABULARY_TERMS * 0.9 && (
            <p
              className="text-muted-foreground text-xs tabular-nums"
              data-slot="custom-words-count"
            >
              {t("count", {
                count: words.length,
                limit: MAX_TRANSCRIPTION_VOCABULARY_TERMS,
              })}
            </p>
          )}
        </li>
      )}
    </SettingsSection>
  );
};

/** Whether the list holds `word` already, whatever its case, the way the
 *  native side keeps each word once. */
const listed = (
  words: readonly DictationCustomWord[],
  word: string,
): boolean => {
  const key = word.toLocaleLowerCase();
  return words.some((known) => known.word.toLocaleLowerCase() === key);
};

/**
 * The forms one custom word is misheard as, inline under the words: added
 * and removed through `onSave` with the whole list. A form already listed
 * as a word or as a form of any word is refused, as the native side would
 * drop it or two words would claim it. Escape in its field closes it.
 */
const MisheardForms = ({
  custom,
  id,
  onClose,
  onSave,
  saving,
  words,
}: {
  custom: DictationCustomWord;
  id: string;
  onClose: () => void;
  onSave: (words: DictationCustomWord[]) => Promise<SaveOutcome>;
  /** A save of the list has not answered yet. */
  saving: boolean;
  words: readonly DictationCustomWord[];
}) => {
  const t = useTranslations("dictation.customWords");
  const tDialog = useTranslations("dialog");
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState<FormProblem | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const full = custom.misheard.length >= MAX_DICTATION_MISHEARD_FORMS;
  useMountEffect(() => {
    field.current?.focus();
  });

  const withForms = (misheard: string[]) =>
    words.map((known) =>
      known.word === custom.word
        ? { word: known.word, misheard }
        : { word: known.word, misheard: known.misheard },
    );

  const save = async (misheard: string[]) => {
    const saved = await onSave(withForms(misheard));
    if (saved !== "busy") {
      setProblem(saved === "saved" ? null : "failed");
    }
    return saved === "saved";
  };

  const add = async () => {
    const reading = readDictationMisheardForm(draft);
    if (reading.type === "blank") {
      return;
    }
    if (reading.type !== "term") {
      setProblem("invalid");
      return;
    }
    const taken = words.some(
      ({ word, misheard }) =>
        dictationTermKey(word) === reading.key ||
        misheard.some((form) => dictationTermKey(form) === reading.key),
    );
    if (taken) {
      setProblem("duplicate");
      return;
    }
    if (full) {
      setProblem("full");
      return;
    }
    const submitted = draft;
    if (await save([...custom.misheard, reading.term])) {
      // What was typed while the save was out stays.
      setDraft((current) => (current === submitted ? "" : current));
    }
  };

  const problemText = (shown: FormProblem) => {
    switch (shown) {
      case "duplicate":
        return t("misheard.duplicate");
      case "full":
        return t("misheard.full", { limit: MAX_DICTATION_MISHEARD_FORMS });
      case "invalid":
        return t("misheard.invalid", {
          limit: MAX_TRANSCRIPTION_VOCABULARY_TERM_LENGTH,
        });
      case "failed":
        return t("failed");
      default:
        shown satisfies never;
        return panic("Unhandled misheard form problem");
    }
  };

  return (
    <section
      aria-label={t("misheard.title", { word: custom.word })}
      className="bg-muted-subtle flex flex-col gap-2 rounded-lg border p-3"
      id={id}
    >
      <p className="text-sm font-medium">
        {t("misheard.title", { word: custom.word })}
      </p>
      <p className="text-muted-foreground text-xs">
        {t("misheard.description", { word: custom.word })}
      </p>
      {custom.misheard.length > 0 && (
        <ul
          aria-label={t("misheard.title", { word: custom.word })}
          className="flex flex-wrap gap-1.5"
        >
          {custom.misheard.map((form) => (
            <li
              className="bg-muted flex max-w-full items-center gap-0.5 rounded-lg ps-2.5 text-sm"
              key={form}
            >
              <TruncatedText className="min-w-0">{form}</TruncatedText>
              <Button
                aria-label={t("remove", { word: form })}
                onClick={() => {
                  void save(custom.misheard.filter((known) => known !== form));
                }}
                size="icon"
                variant="ghost"
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Form
        density="compact"
        layout="inline"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <Input
          aria-label={t("misheard.input", { word: custom.word })}
          autoComplete="off"
          className="min-w-0 flex-1"
          maxLength={MAX_TRANSCRIPTION_VOCABULARY_TERM_LENGTH}
          onChange={(event) => {
            setDraft(event.target.value);
            if (problem !== "failed") {
              setProblem(null);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              onClose();
            }
          }}
          placeholder={t("misheard.input", { word: custom.word })}
          ref={field}
          spellCheck={false}
          value={draft}
        />
        <Button
          disabled={draft.trim() === "" || full}
          loading={saving}
          disabledReason={
            full
              ? problemText("full")
              : t("misheard.input", { word: custom.word })
          }
          type="submit"
          variant="outline"
        >
          {t("add")}
        </Button>
      </Form>
      {problem === null ? null : (
        <p className="text-destructive-foreground text-xs" role="alert">
          {problemText(problem)}
        </p>
      )}
      <div>
        <Button onClick={onClose} variant="ghost">
          {tDialog("close")}
        </Button>
      </div>
    </section>
  );
};
