import { useState } from "react";

import { useTranslations } from "use-intl";

import { SettingsRow, settingsRowIds } from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";
import { Textarea } from "@stll/ui/textarea";

import type {
  VoiceCommand,
  VoicePhrases,
  VoicePhrasesChoice,
} from "../shared/voice-phrases";
import { DictationDetail } from "./DictationDetail";

const ROW_IDS = {
  instruction: "dictation-instruction-phrases",
  stop: "dictation-stop-phrases",
} as const satisfies Record<VoiceCommand, string>;

/** The phrases the field holds, one a line. */
const linesOf = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

/**
 * Whether a dictation listens for the phrases of one voice command, and
 * which: the speaker's own, one a line, or with the field empty the
 * built-in ones for their languages, which the empty field shows. Saved
 * when the field is left; the native side refuses a list it cannot listen
 * for.
 *
 * The field shows what is stored until the speaker edits it, and again once
 * the edit is saved; an edit the native side refused stays for another try.
 */
export const DictationVoicePhrasesRow = ({
  command,
  copy,
  onChange,
  onDiscard,
  phrases,
}: {
  command: VoiceCommand;
  /** The row's title and description, and the field's label. */
  copy: { description: string; label: string; title: string };
  onDiscard: () => void;
  onChange: (choice: VoicePhrasesChoice) => Promise<boolean>;
  phrases: VoicePhrases;
}) => {
  const t = useTranslations("dictation.voicePhrases");
  const id = ROW_IDS[command];
  const ids = settingsRowIds(id);
  const stored = phrases.mode === "own" ? phrases.phrases.join("\n") : "";
  /** The speaker's edit not yet saved; null shows what is stored. */
  const [draft, setDraft] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  /** Saves `choice`; once saved, the field shows what is stored again,
   *  unless the speaker edited it meanwhile. */
  const save = async (choice: VoicePhrasesChoice, submitted: string | null) => {
    const saved = await onChange(choice);
    setFailed(!saved);
    if (saved) {
      setDraft((current) => (current === submitted ? null : current));
    }
  };
  const saveDraft = async () => {
    if (draft === null) {
      return;
    }
    const lines = linesOf(draft);
    if (lines.join("\n") === stored) {
      setDraft(null);
      onDiscard();
      return;
    }
    await save(
      lines.length === 0
        ? { mode: "builtIn" }
        : { mode: "own", phrases: lines },
      draft,
    );
  };
  const on = phrases.mode !== "off";
  return (
    <SettingsRow
      depth="nested"
      footer={
        <>
          {on && (
            <Textarea
              aria-describedby={ids.description}
              aria-invalid={failed || undefined}
              aria-label={copy.label}
              maxRows={8}
              onBlur={() => {
                void saveDraft();
              }}
              onChange={(event) => {
                setDraft(event.currentTarget.value);
                setFailed(false);
              }}
              placeholder={phrases.builtIn.join("\n")}
              rows={2}
              spellCheck={false}
              value={draft ?? stored}
            />
          )}
          {/* Also when turning the phrases on failed. */}
          {failed && (
            <p
              className="text-destructive-foreground mt-1.5 text-xs"
              role="alert"
            >
              {t("saveFailed")}
            </p>
          )}
        </>
      }
      id={id}
      title={
        <DictationDetail
          descriptionId={ids.description}
          detail={on ? `${copy.description} ${t("hint")}` : copy.description}
          title={copy.title}
        />
      }
    >
      <Switch
        aria-describedby={ids.description}
        aria-labelledby={ids.label}
        checked={on}
        onCheckedChange={(checked) => {
          void save(checked ? { mode: "builtIn" } : { mode: "off" }, draft);
        }}
      />
    </SettingsRow>
  );
};
