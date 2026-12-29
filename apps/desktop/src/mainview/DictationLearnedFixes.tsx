import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { useMountEffect } from "@stll/ui/effects";
import { ListEmpty } from "@stll/ui/list";
import {
  SettingsRow,
  settingsRowIds,
  SettingsSection,
} from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";

import { subscribeDesktopEvent } from "../shared/desktop-events";
import type {
  LearnFromEditsChoice,
  LearnFromEditsState,
} from "../shared/learn-from-edits";
import { useSettingChanges } from "../shared/use-setting-changes";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import { isLearnedView, listedFixes } from "./dictation-learned";
import type { LearnedFix } from "./dictation-learned";
import { DictationDetail } from "./DictationDetail";

const NO_FIXES: LearnedFix[] = [];

/** Mirrors `CHANGED_EVENT` in `dictation_learned.rs`; payload-free. */
const LEARNED_CHANGED_EVENT = "dictation-learned-changed";
const ROW_ID = "dictation-learned";

/**
 * The fixes stella learned for how the speaker spells dictated words, each
 * with a switch, and a way to delete them all, here and on the speaker's
 * other devices. Fixes still being learned, or corrected another way, are
 * not listed; deleting removes them too. When the list cannot be read it
 * says so, with a way to try again, and deleting still works.
 */
export const DictationLearnedFixes = ({
  learnFromEdits,
  shortcut,
}: {
  learnFromEdits: LearnFromEditsRowProps;
  shortcut: string;
}) => {
  const t = useTranslations("dictation.learned");
  const tSettings = useTranslations("settings");
  const tClipboard = useTranslations("clipboard");
  const tClipboardSettings = useTranslations("clipboardSettings");
  const [stored, setStored] = useState<Stored>({ status: "reading" });
  const [deleting, setDeleting] = useState(false);
  const ids = settingsRowIds(ROW_ID);
  const storedFixes = stored.status === "read" ? stored.fixes : NO_FIXES;
  const {
    act,
    change,
    failed,
    values: all,
  } = useSettingChanges<LearnedFix[], `fix:${string}` | "delete">(storedFixes, {
    // Each switch and the deletion of them all write the same list.
    queueOf: () => "fixes",
  });

  const read = async () => {
    setStored(await readLearned());
  };

  useMountEffect(() => {
    let disposed = false;
    const reread = async () => {
      const next = await readLearned();
      if (!disposed) {
        setStored(next);
      }
    };
    const stopListening = subscribeDesktopEvent({
      event: LEARNED_CHANGED_EVENT,
      handler: () => {
        void reread();
      },
      onError: reportFailure,
    });
    void reread();
    return () => {
      disposed = true;
      stopListening();
    };
  });

  /** Saves a change; its answer is the list it leaves. */
  const save = (command: () => Promise<unknown>) => async () => {
    const result = await Result.tryPromise(command);
    if (Result.isOk(result) && isLearnedView(result.value)) {
      setStored({ fixes: result.value.fixes, status: "read" });
      return true;
    }
    reportFailure();
    return false;
  };

  const listed = listedFixes(all);
  const learning = t("description", { shortcut });
  const nothingToDelete = stored.status === "read" && all.length === 0;

  return (
    <SettingsSection title={t("group")}>
      {stored.status === "unreadable" ||
      (failed !== null && failed !== "delete") ||
      learnFromEdits.state === "unsupported" ? (
        <SettingsRow
          footer={
            <LearnedProblem
              failed={failed !== null && failed !== "delete"}
              stored={stored}
            />
          }
          id={ROW_ID}
          title={<DictationDetail title={t("title")} detail={learning} />}
        >
          {stored.status === "unreadable" && (
            <Button
              onClick={() => {
                void read();
              }}
              variant="ghost"
            >
              {tSettings("tryAgain")}
            </Button>
          )}
        </SettingsRow>
      ) : null}
      <LearnFromEditsRow {...learnFromEdits} learning={learning} />
      {stored.status === "read" && all.length > 0 && listed.length === 0 && (
        <ListEmpty>{t("empty")}</ListEmpty>
      )}
      {listed.map((fix) => (
        <LearnedFixRow
          fix={fix}
          key={fix.from}
          onSwitch={(status) => {
            change(
              `fix:${fix.from}`,
              (shown) =>
                shown.map((entry) =>
                  entry.from === fix.from ? { ...entry, status } : entry,
                ),
              save(async () =>
                invoke<unknown>("dictation_learned_switch", {
                  from: fix.from,
                  status,
                }),
              ),
            );
          }}
        />
      ))}
      {/* Deletion includes corrections still being learned. */}
      {nothingToDelete ? null : (
        <li className="px-4 py-2.5">
          <span hidden id={ids.description}>
            {learning}
          </span>
          <Button
            aria-describedby={ids.description}
            onClick={() => setDeleting(true)}
            variant="outline"
          >
            {t("delete")}
          </Button>
        </li>
      )}
      {/* The list can empty before the delete answers: the question stays
          until it has its answer. */}
      <DestructiveConfirm
        cancelLabel={tClipboard("cancel")}
        confirmLabel={t("delete")}
        description={t("deleteConfirmation")}
        describeFailure={() => tClipboardSettings("errorSave")}
        onConfirm={async () => {
          const deleted = await act(
            "delete",
            save(async () => invoke<unknown>("dictation_learned_delete")),
          );
          return deleted
            ? "done"
            : { type: "failed", message: tClipboardSettings("errorSave") };
        }}
        onOpenChange={setDeleting}
        open={deleting}
        title={t("delete")}
      />
    </SettingsSection>
  );
};

type LearnFromEditsRowProps = {
  /** Resolves to whether the native side stored the choice. */
  onChange: (choice: LearnFromEditsChoice) => Promise<boolean>;
  /** How long after a dictation its field is read at most. */
  seconds: number;
  state: LearnFromEditsState;
};

const LEARN_FROM_EDITS_ROW_ID = "dictation-learn-from-edits";

/** Whether stella reads the field a dictation went into again to learn
 *  from the speaker's corrections: off by default, and only a note where
 *  the organization turned it off. Not offered where it cannot work. */
const LearnFromEditsRow = ({
  learning,
  onChange,
  seconds,
  state,
}: LearnFromEditsRowProps & { learning: string }) => {
  const t = useTranslations("dictation.learnFromEdits");
  const ids = settingsRowIds(LEARN_FROM_EDITS_ROW_ID);
  const [failed, setFailed] = useState(false);
  const choose = async (choice: LearnFromEditsChoice) => {
    setFailed(!(await onChange(choice)));
  };
  if (state === "unsupported") {
    return null;
  }
  const managed = state === "turnedOffByOrganization";
  return (
    <SettingsRow
      description={managed ? undefined : t("summary", { seconds })}
      disabled={managed}
      footer={<LearnFromEditsNote failed={failed} managed={managed} />}
      id={LEARN_FROM_EDITS_ROW_ID}
      title={
        <DictationDetail
          title={t("title")}
          descriptionId="dictation-learning-detail"
          detail={`${t("description", { seconds })} ${learning}`}
        />
      }
    >
      <Switch
        aria-describedby="dictation-learning-detail"
        aria-labelledby={ids.label}
        checked={state === "on"}
        disabled={managed}
        onCheckedChange={(checked) => {
          void choose(checked ? "on" : "off");
        }}
      />
    </SettingsRow>
  );
};

const LearnFromEditsNote = ({
  failed,
  managed,
}: {
  failed: boolean;
  managed: boolean;
}) => {
  const t = useTranslations("dictation");
  if (managed) {
    return (
      <p className="text-muted-foreground text-xs">
        {t("learnFromEdits.managed")}
      </p>
    );
  }
  return failed ? (
    <p className="text-destructive-foreground text-xs" role="alert">
      {t("learned.failed")}
    </p>
  ) : null;
};

const LearnedFixRow = ({
  fix,
  onSwitch,
}: {
  fix: LearnedFix;
  onSwitch: (status: "on" | "off") => void;
}) => {
  const t = useTranslations("dictation.learned");
  const label = t("fix", { from: fix.from, to: fix.to });
  return (
    <li className="flex items-center gap-3 px-4 py-2">
      <span className="min-w-0 flex-1 text-sm wrap-break-word">{label}</span>
      <Switch
        aria-label={label}
        checked={fix.status === "on"}
        onCheckedChange={(checked) => {
          onSwitch(checked ? "on" : "off");
        }}
      />
    </li>
  );
};

const LearnedProblem = ({
  failed,
  stored,
}: {
  failed: boolean;
  stored: Stored;
}) => {
  const t = useTranslations("dictation.learned");
  if (stored.status === "unreadable") {
    return (
      <p className="text-destructive-foreground text-xs" role="alert">
        {t("unreadable")}
      </p>
    );
  }
  return failed ? (
    <p className="text-destructive-foreground text-xs" role="alert">
      {t("failed")}
    </p>
  ) : null;
};

const readLearned = async (): Promise<Stored> => {
  const result = await Result.tryPromise(async () =>
    invoke<unknown>("dictation_learned_get"),
  );
  return Result.isOk(result) && isLearnedView(result.value)
    ? { fixes: result.value.fixes, status: "read" }
    : { status: "unreadable" };
};

/** The learned fixes as this computer read them, or that it could not. */
type Stored =
  | { status: "reading" }
  | { fixes: LearnedFix[]; status: "read" }
  | { status: "unreadable" };

const reportFailure = (rejection?: unknown) => {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
    operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
    ...rejectionReason(rejection),
    window: DESKTOP_TELEMETRY_WINDOWS.main,
  });
};
