import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { AlertTriangleIcon, XIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { SetupHeading } from "@stll/ui/setup-frame";
import { SetupFooter } from "@stll/ui/setup-screen";
import { cn } from "@stll/ui/utils";

const DELIMITERS = /[,;\n\t]/u;

const getDomain = (email: string) => email.split("@")[1]?.toLowerCase() ?? "";

const hasWhitespace = (value: string) => {
  for (const char of value) {
    if (char.trim() === "") {
      return true;
    }
  }
  return false;
};

const isValidEmail = (value: string) => {
  const atIndex = value.indexOf("@");
  if (
    atIndex <= 0 ||
    atIndex !== value.lastIndexOf("@") ||
    atIndex === value.length - 1 ||
    hasWhitespace(value)
  ) {
    return false;
  }

  const domain = value.slice(atIndex + 1);
  const dotIndex = domain.indexOf(".");
  return dotIndex > 0 && dotIndex < domain.length - 1;
};

type ParsedInviteEmails = {
  valid: string[];
  invalid: string[];
};

const parseInviteEmails = (
  raw: string,
  existingEmails: readonly string[],
): ParsedInviteEmails => {
  const tokens = raw.split(DELIMITERS).flatMap((s) => {
    const trimmed = s.trim();
    return trimmed ? [trimmed] : [];
  });

  const valid: string[] = [];
  const invalid: string[] = [];
  const existingEmailSet = new Set(existingEmails);
  const validEmailSet = new Set<string>();

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (!isValidEmail(lower)) {
      invalid.push(token);
      continue;
    }

    if (existingEmailSet.has(lower) || validEmailSet.has(lower)) {
      continue;
    }

    valid.push(lower);
    validEmailSet.add(lower);
  }

  return { valid, invalid };
};

type InviteStepProps = {
  emails: readonly string[];
  isSubmitting: boolean;
  onBack: () => void;
  onEmailsChange: (emails: string[]) => void;
  onNext: (emails: string[]) => void;
  userEmail: string;
};

/** Who else works in the team. With nobody to invite yet, its one way on is
 *  Skip. */
export const InviteStep = ({
  emails,
  isSubmitting,
  onBack,
  onEmailsChange,
  onNext,
  userEmail,
}: InviteStepProps) => {
  const userDomain = getDomain(userEmail);
  const t = useTranslations();
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const processInput = (raw: string) => {
    const { valid, invalid } = parseInviteEmails(raw, emails);

    if (valid.length > 0) {
      onEmailsChange([...emails, ...valid]);
    }

    if (invalid.length > 0) {
      setError(
        t("onboarding.inviteInvalidEmail", {
          value: invalid.join(", "),
        }),
      );
      setInput(invalid.join(", "));
      // Flash the input
      const el = inputRef.current;
      if (el) {
        el.classList.add("ring-2", "ring-destructive");
        setTimeout(() => {
          el.classList.remove("ring-2", "ring-destructive");
        }, 600);
      }
    } else {
      setError("");
      setInput("");
    }
  };

  const removeEmail = (email: string) => {
    onEmailsChange(emails.filter((e) => e !== email));
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === "Tab" || e.key === ",") {
      e.preventDefault();
      if (input.trim()) {
        processInput(input);
      }
    }
    if (e.key === "Backspace" && input === "" && emails.length > 0) {
      onEmailsChange(emails.slice(0, -1));
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    e.preventDefault();
    processInput(e.clipboardData.getData("text"));
  };

  const hasNobody = emails.length === 0 && input.trim() === "";

  /** An address typed but not yet added counts; one that is not an address
   *  keeps the step open and says so. */
  const advance = () => {
    const { valid, invalid } = parseInviteEmails(input, emails);
    if (input.trim()) {
      processInput(input);
    }
    if (invalid.length === 0) {
      onNext([...emails, ...valid]);
    }
  };

  return (
    <>
      <SetupHeading
        reason={t("onboarding.inviteSubtitle")}
        title={t("onboarding.inviteTitle")}
      />

      <div className="mt-8 flex flex-col gap-3">
        {/* Email chips */}
        {emails.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {emails.map((email) => {
              const isExternal =
                userDomain.length > 0 && getDomain(email) !== userDomain;
              return (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm",
                    isExternal
                      ? "bg-warning/10 text-warning-foreground border-warning/20 border"
                      : "bg-accent text-foreground",
                  )}
                  key={email}
                >
                  {isExternal && (
                    <AlertTriangleIcon className="text-warning size-3 shrink-0" />
                  )}
                  <BidiText as="span" direction="ltr">
                    {email}
                  </BidiText>
                  <Button
                    aria-label={t("common.remove")}
                    disabled={isSubmitting}
                    disabledReason={t("common.sending")}
                    onClick={() => removeEmail(email)}
                    size="inline"
                    tooltip={t("common.remove")}
                    variant="muted"
                  >
                    <XIcon className="size-3" />
                  </Button>
                </span>
              );
            })}
            {userDomain.length > 0 &&
              emails.some((e) => getDomain(e) !== userDomain) && (
                <p className="text-warning text-xs">
                  <AlertTriangleIcon className="me-1 inline size-3" />
                  {t("onboarding.inviteExternal")}
                </p>
              )}
          </div>
        )}

        <Input
          aria-label={t("common.email")}
          autoFocus
          disabled={isSubmitting}
          onChange={(e) => {
            setInput(e.target.value);
            if (error) {
              setError("");
            }
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder="colleague@example.com"
          ref={inputRef}
          value={input}
        />
        {error ? (
          <p className="text-destructive text-xs">{error}</p>
        ) : (
          <p className="text-muted-foreground text-xs">
            {t("onboarding.inviteHint")}
          </p>
        )}
      </div>

      <SetupFooter
        back={{
          label: t("common.back"),
          onAct: onBack,
          waitingFor: isSubmitting ? t("common.sending") : undefined,
        }}
        primary={
          hasNobody
            ? {
                busy: isSubmitting,
                label: t("common.skip"),
                onAct: advance,
                skips: true,
              }
            : {
                busy: isSubmitting,
                label: t("onboarding.continue"),
                onAct: advance,
              }
        }
      />
    </>
  );
};
