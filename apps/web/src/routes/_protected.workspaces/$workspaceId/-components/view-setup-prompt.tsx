import type { LucideIcon } from "@stll/ui/icons";

type ViewSetupPromptProps = {
  icon: LucideIcon;
  message: string;
  hint?: string;
};

/**
 * What a matter view shows before it can lay out any rows: the setting it
 * still needs (a property to group or date by). Not an empty collection: rows
 * may well exist, so the first-use and miss states of `CollectionEmpty` do not
 * apply.
 */
export const ViewSetupPrompt = ({
  icon: Icon,
  message,
  hint,
}: ViewSetupPromptProps) => (
  <div className="flex flex-1 items-center justify-center p-8">
    <div className="flex flex-col items-center gap-3 text-center">
      <Icon className="text-muted-foreground size-8" />
      <div>
        <p className="text-muted-foreground text-sm">{message}</p>
        {hint && (
          <p className="text-foreground-strong-muted mt-1 text-xs">{hint}</p>
        )}
      </div>
    </div>
  </div>
);
