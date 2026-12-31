import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  DICTATION_TERM_IMPORT_MODES,
  type DictationCustomWord,
  type DictationTermFileFormat,
  dictationTermFileFormat,
  dictationTermFileRows,
  dictationTermFileText,
  type DictationTermImportMode,
  planDictationTermImport,
  readDictationTermImport,
} from "@stll/api-contract/dictation-vocabulary";
import {
  MAX_TRANSCRIPTION_VOCABULARY_TERM_LENGTH,
  MAX_TRANSCRIPTION_VOCABULARY_TERMS,
} from "@stll/api-contract/transcription";
import { Button } from "@stll/ui/button";
import { EllipsisIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";
import { SettingsRow } from "@stll/ui/settings";
import { ToggleGroup, ToggleGroupItem } from "@stll/ui/toggle-group";

import { DictationDetail } from "./DictationDetail";

/** Why the native side could not read or write a file
 *  (`dictation_words_file.rs`). */
const FILE_FAILURES = [
  "tooLarge",
  "notText",
  "unreadable",
  "unwritable",
  "unavailable",
] as const;

type FileFailure = (typeof FILE_FAILURES)[number];

type Problem = FileFailure | "empty" | "applyFailed";

type Review = {
  name: string;
  rows: DictationCustomWord[];
  mode: DictationTermImportMode;
};

type Picked =
  { status: "cancelled" } | { status: "picked"; name: string; text: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPicked = (value: unknown): value is Picked =>
  isRecord(value) &&
  (value["status"] === "cancelled" ||
    (value["status"] === "picked" &&
      typeof value["name"] === "string" &&
      typeof value["text"] === "string"));

/** The reason a failed command names; anything else reads as unreadable,
 *  never as an empty list. */
const failureOf = (error: unknown): FileFailure => {
  const reason = isRecord(error) ? error["reason"] : undefined;
  return FILE_FAILURES.find((known) => known === reason) ?? "unreadable";
};

/**
 * Importing the custom words and their misheard forms from a text or CSV
 * file, after a review of what is added, skipped and refused, and
 * exporting the list to one.
 * `onChange` resolves to whether the native side stored the new list.
 */
export const DictationWordsTransfer = ({
  onChange,
  words,
}: {
  onChange: (words: DictationCustomWord[]) => Promise<boolean>;
  words: readonly DictationCustomWord[];
}) => {
  const t = useTranslations("dictation.customWords.transfer");
  const wordsText = useTranslations("dictation.customWords");
  const tDialog = useTranslations("dialog");
  const [review, setReview] = useState<Review | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);

  const open = async () => {
    setProblem(null);
    setBusy(true);
    const result = await Result.tryPromise(async () =>
      invoke<unknown>("dictation_words_open_file"),
    );
    setBusy(false);
    if (Result.isError(result)) {
      setProblem(failureOf(result.error.cause));
      return;
    }
    if (!isPicked(result.value)) {
      setProblem("unreadable");
      return;
    }
    if (result.value.status === "cancelled") {
      return;
    }
    const { name, text } = result.value;
    const rows = dictationTermFileRows(
      text,
      dictationTermFileFormat(name, text),
    );
    const imported = readDictationTermImport(rows.map(({ word }) => word));
    if (
      imported.terms.length === 0 &&
      imported.tooLong === 0 &&
      imported.invalid === 0
    ) {
      setProblem("empty");
      return;
    }
    setReview({ name, rows, mode: "merge" });
  };

  const save = async (format: DictationTermFileFormat) => {
    setProblem(null);
    const result = await Result.tryPromise(async () =>
      invoke<unknown>("dictation_words_save_file", {
        request: {
          format,
          fileName: t("fileName"),
          text: dictationTermFileText(words, format),
        },
      }),
    );
    if (Result.isError(result)) {
      setProblem(failureOf(result.error.cause));
    }
  };

  const plan =
    review === null
      ? null
      : planDictationTermImport({
          current: words,
          rows: review.rows,
          mode: review.mode,
          limit: MAX_TRANSCRIPTION_VOCABULARY_TERMS,
        });

  const apply = async () => {
    if (plan === null) {
      return;
    }
    setBusy(true);
    const stored = await onChange(plan.words);
    setBusy(false);
    if (stored) {
      setReview(null);
    } else {
      setProblem("applyFailed");
    }
  };

  const problemText = (shown: Problem) => {
    switch (shown) {
      case "tooLarge":
        return t("tooLarge");
      case "notText":
        return t("notText");
      case "unreadable":
        return t("unreadable");
      case "unwritable":
        return t("unwritable");
      case "unavailable":
        return t("unavailable");
      case "empty":
        return t("empty");
      case "applyFailed":
        return t("applyFailed");
      default:
        shown satisfies never;
        return panic("Unhandled custom words file problem");
    }
  };

  return (
    <>
      <SettingsRow
        id="dictation-custom-words"
        description={wordsText("summary")}
        title={
          <DictationDetail
            title={wordsText("group")}
            descriptionId="dictation-custom-words-detail"
            detail={
              words.length === 0
                ? wordsText("description")
                : `${wordsText("description")} ${wordsText("count", {
                    count: words.length,
                    limit: MAX_TRANSCRIPTION_VOCABULARY_TERMS,
                  })}`
            }
          />
        }
      >
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                loading={busy}
                aria-label={t("options")}
              />
            }
          >
            <EllipsisIcon aria-hidden="true" />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem
              closeOnClick
              onClick={() => {
                void open();
              }}
            >
              {t("import")}
            </MenuItem>
            <MenuSub>
              <MenuSubTrigger disabled={words.length === 0}>
                {t("export")}
              </MenuSubTrigger>
              <MenuSubPopup>
                <MenuItem
                  closeOnClick
                  onClick={() => {
                    void save("text");
                  }}
                >
                  {t("exportText")}
                </MenuItem>
                <MenuItem
                  closeOnClick
                  onClick={() => {
                    void save("csv");
                  }}
                >
                  {t("exportCsv")}
                </MenuItem>
              </MenuSubPopup>
            </MenuSub>
          </MenuPopup>
        </Menu>
      </SettingsRow>
      {(problem !== null || review !== null) && (
        <li className="flex flex-col gap-2 px-4 py-3">
          {problem === null ? null : (
            <p className="text-destructive-foreground text-xs" role="alert">
              {problemText(problem)}
            </p>
          )}
          {review === null || plan === null ? null : (
            <section
              aria-label={t("reviewTitle", { name: review.name })}
              className="bg-muted-subtle flex flex-col gap-2 rounded-lg border p-3"
            >
              <p className="text-sm font-medium">
                {t("reviewTitle", { name: review.name })}
              </p>
              <ToggleGroup<DictationTermImportMode>
                aria-label={t("mode")}
                onValueChange={(value) => {
                  const mode = value.at(0);
                  if (mode !== undefined) {
                    setReview({ ...review, mode });
                  }
                }}
                size="sm"
                value={[review.mode]}
              >
                {DICTATION_TERM_IMPORT_MODES.map((mode) => (
                  <ToggleGroupItem<DictationTermImportMode>
                    key={mode}
                    value={mode}
                  >
                    {mode === "merge" ? t("merge") : t("replace")}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
              <ul className="text-muted-foreground flex flex-col gap-0.5 text-xs tabular-nums">
                <li>{t("added", { count: plan.added })}</li>
                {plan.listed > 0 && (
                  <li>{t("listed", { count: plan.listed })}</li>
                )}
                {plan.repeated > 0 && (
                  <li>{t("repeated", { count: plan.repeated })}</li>
                )}
                {plan.removed > 0 && (
                  <li>{t("removed", { count: plan.removed })}</li>
                )}
                {plan.tooLong > 0 && (
                  <li>
                    {t("tooLong", {
                      count: plan.tooLong,
                      limit: MAX_TRANSCRIPTION_VOCABULARY_TERM_LENGTH,
                    })}
                  </li>
                )}
                {plan.invalid > 0 && (
                  <li>{t("invalid", { count: plan.invalid })}</li>
                )}
                {plan.misheardLeftOut > 0 && (
                  <li>
                    {t("misheardLeftOut", { count: plan.misheardLeftOut })}
                  </li>
                )}
                {plan.overLimit > 0 && (
                  <li>
                    {t("overLimit", {
                      count: plan.overLimit,
                      limit: MAX_TRANSCRIPTION_VOCABULARY_TERMS,
                    })}
                  </li>
                )}
              </ul>
              <div className="flex gap-1.5">
                <Button
                  loading={busy}
                  onClick={() => {
                    void apply();
                  }}
                >
                  {t("confirm")}
                </Button>
                <Button
                  onClick={() => {
                    setReview(null);
                  }}
                  variant="ghost"
                >
                  {tDialog("cancel")}
                </Button>
              </div>
            </section>
          )}
        </li>
      )}
    </>
  );
};
