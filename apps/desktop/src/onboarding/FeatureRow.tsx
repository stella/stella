import type { ReactNode } from "react";

type FeatureRowProps = {
  description: string;
  icon: ReactNode;
  title: string;
};

/** One thing the app does: an icon, a name, and one short line. */
export const FeatureRow = ({ description, icon, title }: FeatureRowProps) => (
  <li className="flex items-center gap-4">
    <span
      aria-hidden="true"
      className="bg-muted text-foreground grid size-10 shrink-0 place-items-center rounded-xl"
    >
      {icon}
    </span>
    <span className="min-w-0 flex-1">
      <span className="block text-sm font-medium">{title}</span>
      <span className="text-muted-foreground block text-sm text-pretty">
        {description}
      </span>
    </span>
  </li>
);
