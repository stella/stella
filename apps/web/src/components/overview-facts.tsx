import type { ReactNode } from "react";

import { Link, type LinkProps } from "@tanstack/react-router";

import { Button } from "@stll/ui/button";
import { cn } from "@stll/ui/utils";

import { OVERVIEW_FACTS_CLASS } from "@/components/overview-facts.pending";

/** What a page's subject amounts to, in one quiet line under its name. */
export const OverviewFacts = ({ children }: { children: ReactNode }) => (
  <ul className={cn(OVERVIEW_FACTS_CLASS, "empty:hidden")}>{children}</ul>
);

type OverviewFactProps = {
  /** Where the fact is explained; absent while its place is not known. */
  link?: Pick<LinkProps, "params" | "to"> | undefined;
  onClick?: (() => void) | undefined;
  text: string;
  tone?: "default" | "destructive" | undefined;
};

/** One fact. A count of zero is no fact: its caller leaves it out. */
export const OverviewFact = ({
  link,
  onClick,
  text,
  tone = "default",
}: OverviewFactProps) => {
  const body = (
    <span
      className={cn(
        "underline-offset-4 hover:underline",
        tone === "destructive" ? "text-destructive" : "hover:text-foreground",
      )}
    >
      {text}
    </span>
  );
  if (link !== undefined) {
    return (
      <li>
        <Link {...link}>{body}</Link>
      </li>
    );
  }
  if (onClick !== undefined) {
    return (
      <li>
        <Button onClick={onClick} variant="plain">
          {body}
        </Button>
      </li>
    );
  }
  return <li>{text}</li>;
};
