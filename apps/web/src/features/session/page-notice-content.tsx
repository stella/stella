import { Button } from "@stll/ui/button";
import { TruncatedTextFace } from "@stll/ui/truncated-text-face";
import { cn } from "@stll/ui/utils";

import type { PageNotice, PageNoticeAction } from "@/lib/account/page-notices";
import { TOOLBAR_ROW_MIN_HEIGHT } from "@/lib/consts";

type NoticeContentProps = {
  notice: PageNotice;
  busy: boolean;
  run: (handler: () => void) => void;
  /** On the page, or at the start or the end of the open dialog. */
  place: "page" | "start" | "end";
  announce: boolean;
};

/** The sentence is never cut; the row follows the room it has, not the page. */
export const NoticeContent = ({
  notice: { action, compact, description, title },
  busy,
  run,
  place,
  announce,
}: NoticeContentProps) => (
  <div className="@container/notice">
    <div
      role={announce ? "alert" : undefined}
      className={cn(
        "flex min-w-0 flex-col justify-center gap-2 text-sm",
        place === "page"
          ? [
              TOOLBAR_ROW_MIN_HEIGHT,
              "px-4 py-2 @3xl/notice:flex-row @3xl/notice:items-center @3xl/notice:justify-start @3xl/notice:gap-4",
            ]
          : "px-6 py-3",
        place === "end" ? "border-t" : "border-b",
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        <span
          aria-hidden="true"
          className="bg-warning mt-1.5 size-1.5 shrink-0 rounded-full"
        />
        <p className="min-w-0 wrap-anywhere">
          <span className={cn(compact ? "sr-only" : "font-medium")}>
            {title}
          </span>
          {description && <span> {description}</span>}
        </p>
      </div>
      {action && (
        // The main action comes first, so a dialog that opens on its first
        // control never opens on the way out.
        <div
          className={cn(
            "flex min-w-0 flex-col gap-2 @md/notice:flex-row-reverse",
            place === "page" &&
              "@3xl/notice:ms-auto @3xl/notice:max-w-1/2 @3xl/notice:shrink-0",
          )}
        >
          <NoticeAction
            action={action}
            busy={busy}
            run={run}
            // A form's own footer below already has the filled button.
            variant={place === "end" ? "outline" : "default"}
          />
          {action.alternative && (
            <NoticeAction
              action={action.alternative}
              busy={busy}
              run={run}
              variant="outline"
            />
          )}
        </div>
      )}
    </div>
  </div>
);

type NoticeActionProps = Pick<NoticeContentProps, "busy" | "run"> & {
  action: PageNoticeAction;
  variant: "default" | "outline";
};

const NoticeAction = ({ action, busy, run, variant }: NoticeActionProps) => {
  const { label, name, onClick } = action;
  // The name ends the label; a short one can also occur in the words before it.
  const nameAt = name === undefined ? -1 : label.lastIndexOf(name);
  const shared = {
    loading: busy,
    onClick: () => run(onClick),
    size: "sm",
    type: "button",
    variant,
  } as const;
  if (name === undefined || nameAt === -1) {
    return (
      <Button {...shared} className="shrink-0">
        {label}
      </Button>
    );
  }
  return (
    <Button
      {...shared}
      aria-label={label}
      className="min-w-0 shrink"
      tooltip={label}
    >
      <span className="flex min-w-0 items-baseline whitespace-pre">
        <span className="shrink-0">{label.slice(0, nameAt)}</span>
        <TruncatedTextFace dir="auto">{name}</TruncatedTextFace>
        <span className="shrink-0">{label.slice(nameAt + name.length)}</span>
      </span>
    </Button>
  );
};
