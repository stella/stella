import type { ClipboardEvent, KeyboardEvent } from "react";
import { useId } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { AlertTriangleIcon, XIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { cn } from "@stll/ui/utils";

import {
  isInviteList,
  takeInviteText,
} from "@/lib/organization/invite-addresses.logic";
import type { InviteDraft } from "@/lib/organization/invite-addresses.logic";

type InviteAddressFieldProps = {
  "aria-label"?: string;
  disabled?: boolean;
  draft: InviteDraft;
  id?: string;
  /** What to say beside an address that needs a second look. */
  noteOf?: (email: string) => string | undefined;
  onDraftChange: (draft: InviteDraft) => void;
};

/**
 * People to invite, typed one by one or pasted as a list. An address joins the
 * list on Enter, a comma or Tab; the owner takes what is still typed with
 * `takeInviteText` when it goes on.
 */
export const InviteAddressField = ({
  "aria-label": ariaLabel,
  disabled = false,
  draft,
  id,
  noteOf,
  onDraftChange,
}: InviteAddressFieldProps) => {
  const t = useTranslations();
  const messageId = useId();
  const { addresses, invalid, repeated, text } = draft;
  const isInvalid = invalid.length > 0;

  const take = (raw: string) => onDraftChange(takeInviteText(draft, raw));

  /** The text as it would be with `inserted` in place of what is selected. */
  const withInserted = (input: HTMLInputElement, inserted: string) =>
    text.slice(0, input.selectionStart ?? text.length) +
    inserted +
    text.slice(input.selectionEnd ?? text.length);

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (text.trim() !== "") {
      if (event.key === "Enter") {
        event.preventDefault();
        take(text);
      } else if (event.key === "," || event.key === ";") {
        event.preventDefault();
        const next = takeInviteText(
          draft,
          withInserted(event.currentTarget, event.key),
        );
        // What stays behind must not run into the next address.
        onDraftChange(
          next.text === "" ? next : { ...next, text: `${next.text}, ` },
        );
      } else if (event.key === "Tab" && !event.shiftKey) {
        // Focus moves on as well: a wrong address must not hold it.
        take(text);
      }
      return;
    }
    if (event.key === "Backspace" && text === "") {
      onDraftChange({ ...draft, addresses: addresses.slice(0, -1) });
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData("text");
    if (!isInviteList(pasted)) {
      return;
    }
    event.preventDefault();
    take(withInserted(event.currentTarget, `\n${pasted}\n`));
  };

  return (
    <div className="flex flex-col gap-2">
      {addresses.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {addresses.map((email) => {
            const note = noteOf?.(email);
            return (
              <li
                className={cn(
                  "inline-flex max-w-full items-center gap-1 rounded-md px-2 py-1 text-sm",
                  note === undefined
                    ? "bg-accent text-foreground"
                    : "bg-warning/10 text-warning-foreground border-warning/20 border",
                )}
                key={email}
              >
                {note !== undefined && (
                  <AlertTriangleIcon className="text-warning size-3 shrink-0" />
                )}
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-1">
                  <BidiText
                    as="span"
                    className="min-w-0 wrap-anywhere"
                    direction="ltr"
                  >
                    {email}
                  </BidiText>
                  {note !== undefined && (
                    <span className="text-xs">{note}</span>
                  )}
                </span>
                <Button
                  aria-label={t("organization.invitations.removeAddress", {
                    email,
                  })}
                  disabled={disabled}
                  disabledReason={t("common.sending")}
                  onClick={() =>
                    onDraftChange({
                      ...draft,
                      addresses: addresses.filter((other) => other !== email),
                    })
                  }
                  size="inline"
                  tooltip={t("common.remove")}
                  variant="muted"
                >
                  <XIcon className="size-3" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <Input
        aria-describedby={messageId}
        aria-invalid={isInvalid || undefined}
        aria-label={ariaLabel}
        autoCapitalize="none"
        autoComplete="off"
        autoFocus
        dir="ltr"
        disabled={disabled}
        id={id}
        inputMode="email"
        onChange={(event) =>
          onDraftChange({
            addresses,
            invalid: [],
            repeated: [],
            text: event.target.value,
          })
        }
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        placeholder="colleague@example.com"
        spellCheck={false}
        value={text}
      />
      <div aria-live="polite" className="text-xs" id={messageId}>
        {isInvalid && (
          <p className="text-destructive wrap-anywhere">
            {t("onboarding.inviteInvalidEmail", { value: invalid.join(", ") })}
          </p>
        )}
        {repeated.length > 0 && (
          <p className="text-muted-foreground wrap-anywhere">
            {t("organization.invitations.alreadyListed", {
              value: repeated.join(", "),
            })}
          </p>
        )}
        {!isInvalid && repeated.length === 0 && (
          <p className="text-muted-foreground">{t("onboarding.inviteHint")}</p>
        )}
      </div>
    </div>
  );
};
