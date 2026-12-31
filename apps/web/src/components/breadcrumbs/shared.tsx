import { createContext, useContext } from "react";
import type {
  ComponentProps,
  ComponentPropsWithRef,
  PropsWithChildren,
} from "react";

import { createLink } from "@tanstack/react-router";

import { BreadcrumbItem } from "@stll/ui/breadcrumb";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { NameWithSwitcher } from "@/components/breadcrumbs/name-with-switcher";
import type { RouterToPath } from "@/lib/types";

// A view or version can change the URL without adding a breadcrumb.
// A component that draws several items marks its own ancestors as parents.
export const LastBreadcrumb = createContext(true);

const TrailAnchor = ({
  children,
  isParent,
  className,
  ...props
}: ComponentPropsWithRef<"a"> & { isParent?: boolean }) => {
  const current = useContext(LastBreadcrumb) && !isParent;
  return (
    <a
      {...props}
      aria-current={current ? "page" : undefined}
      className={cn(className, current && "text-foreground font-medium")}
    >
      {children}
    </a>
  );
};
export const TrailLink = createLink(TrailAnchor);

type BreadcrumbLinkProps = {
  to: RouterToPath;
  onClick?: () => void;
  /** A crumb for what is open inside the page follows this one. */
  isParent?: boolean;
  /** The arrow that belongs to the name. */
  action?: ComponentProps<typeof NameWithSwitcher>["switcher"];
  /** In a tight row it gives up its room after the crumbs above it. */
  keepsName?: boolean;
};

/** A crumb whose name the row's layout shortens last. */
export const KEPT_CRUMB = { "data-crumb-keep": "" } as const;

export const BreadcrumbLink = ({
  to,
  onClick,
  isParent = false,
  action,
  keepsName = false,
  children,
}: PropsWithChildren<BreadcrumbLinkProps>) => (
  <BreadcrumbItem {...(keepsName ? KEPT_CRUMB : {})}>
    <NameWithSwitcher switcher={action}>
      <TrailLink
        isParent={isParent}
        className="hover:text-foreground max-w-64 min-w-6 py-0.5"
        onClick={onClick}
        to={to}
      >
        <TruncatedText>{children}</TruncatedText>
      </TrailLink>
    </NameWithSwitcher>
  </BreadcrumbItem>
);
