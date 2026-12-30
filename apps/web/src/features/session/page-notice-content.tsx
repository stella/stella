import { Button } from "@stll/ui/button";
import { TOOLBAR_ROW_HEIGHT } from "@stll/ui/layout-tokens";
import { TruncatedTextFace } from "@stll/ui/truncated-text-face";
import { cn } from "@stll/ui/utils";

import type { PageNotice } from "@/lib/account/page-notices";

type NoticeRowProps = {
  notice: PageNotice;
  busy: boolean;
  run: (handler: () => void) => void;
  modal: boolean;
  announce: boolean;
};

export const NoticeContent = ({
  Text,
  notice,
  busy,
  run,
  modal,
  announce,
}: NoticeRowProps & { Text: typeof TruncatedTextFace }) => {
  // Outside the workspace there is no toolbar to match or hint provider.
  const wrap = Text === TruncatedTextFace;
  const lines = modal ? 2 : 1;
  const { title, description, action } = notice;
  return (
    <div
      role={announce ? "alert" : undefined}
      className={cn(
        "flex min-w-0 flex-col gap-2 border-b px-4 py-2 text-sm",
        modal
          ? "border-t border-b-0 px-6 py-3"
          : [
              !wrap && TOOLBAR_ROW_HEIGHT,
              "max-md:h-auto md:flex-row md:items-center md:gap-4",
            ],
      )}
    >
      <div
        className={cn(
          "flex min-w-0 items-start gap-2",
          !modal && "md:items-center",
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "bg-warning size-1.5 shrink-0 rounded-full max-md:mt-1.5",
            modal && "mt-1.5",
          )}
        />
        <Text lines={wrap ? "none" : lines} className="min-w-0 wrap-anywhere">
          <span className={cn(notice.compact ? "sr-only" : "font-medium")}>
            {title}
          </span>
          {description && <span> {description}</span>}
        </Text>
      </div>
      {action && (
        <div
          className={cn(
            "flex min-w-0 flex-wrap-reverse items-start justify-end gap-1",
            !modal && "md:ms-auto md:max-w-1/2 md:shrink-0 md:flex-nowrap",
          )}
        >
          {[action.alternative, action].map(
            (item) =>
              item && (
                <Button
                  key={item.label}
                  size="sm"
                  type="button"
                  className={cn(
                    "min-w-0",
                    item !== action && !modal && "md:shrink",
                  )}
                  variant={modal || item !== action ? "outline" : "default"}
                  tooltip={item.label}
                  loading={busy}
                  onClick={() => run(item.onClick)}
                >
                  {item.label}
                </Button>
              ),
          )}
        </div>
      )}
    </div>
  );
};
