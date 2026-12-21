import type { ReactNode } from "react";

import { useFormatter } from "@/i18n/formatting-context";

export const ProvisionSection = ({
  children,
  title,
  count = null,
}: {
  children: ReactNode;
  title: string;
  count?: number | null;
}) => {
  const format = useFormatter();
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
        {title}
        {count === null ? null : (
          <span className="ms-2 tabular-nums">{format.number(count)}</span>
        )}
      </h3>
      {children}
    </section>
  );
};
