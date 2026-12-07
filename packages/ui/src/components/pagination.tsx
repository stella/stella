"use client";

import type * as React from "react";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";

import {
  ChevronLeftIcon,
  ChevronRightIcon,
  MoreHorizontalIcon,
} from "../icons";
import { cn } from "../lib/utils";
import type { Button } from "./button";
import { buttonVariants } from "./button";
import { DirectionalIcon } from "./directional-icon";

const Pagination = ({
  className,
  ...props
}: React.ComponentProps<"nav"> & {
  /** Names the navigation landmark in the consumer's language. */
  "aria-label": string;
}) => (
  <nav
    className={cn("mx-auto flex w-full justify-center", className)}
    data-slot="pagination"
    {...props}
  />
);

const PaginationContent = ({
  className,
  ...props
}: React.ComponentProps<"ul">) => (
  <ul
    className={cn("flex flex-row items-center gap-1", className)}
    data-slot="pagination-content"
    {...props}
  />
);

const PaginationItem = ({ ...props }: React.ComponentProps<"li">) => (
  <li data-slot="pagination-item" {...props} />
);

type PaginationLinkProps = {
  isActive?: boolean;
  size?: React.ComponentProps<typeof Button>["size"];
} & useRender.ComponentProps<"a">;

function PaginationLink({
  className,
  isActive,
  size = "icon",
  render,
  ...props
}: PaginationLinkProps) {
  const defaultProps = {
    "aria-current": isActive ? ("page" as const) : undefined,
    className: render
      ? className
      : cn(
          buttonVariants({
            size,
            variant: isActive ? "outline" : "ghost",
          }),
          className,
        ),
    "data-active": isActive,
    "data-slot": "pagination-link",
  };

  return useRender({
    defaultTagName: "a",
    props: mergeProps<"a">(defaultProps, props),
    render,
  });
}

/**
 * The step links name themselves with `label`, shown beside the arrow and
 * kept as the accessible name where narrow screens hide the text.
 */
type PaginationStepProps = React.ComponentProps<typeof PaginationLink> & {
  label: string;
};

const PaginationPrevious = ({
  className,
  label,
  ...props
}: PaginationStepProps) => (
  <PaginationLink
    aria-label={label}
    className={cn("max-sm:aspect-square max-sm:p-0", className)}
    size="default"
    {...props}
  >
    <DirectionalIcon className="sm:-ms-1" icon={ChevronLeftIcon} />
    <span className="max-sm:hidden">{label}</span>
  </PaginationLink>
);

const PaginationNext = ({
  className,
  label,
  ...props
}: PaginationStepProps) => (
  <PaginationLink
    aria-label={label}
    className={cn("max-sm:aspect-square max-sm:p-0", className)}
    size="default"
    {...props}
  >
    <span className="max-sm:hidden">{label}</span>
    <DirectionalIcon className="sm:-me-1" icon={ChevronRightIcon} />
  </PaginationLink>
);

const PaginationEllipsis = ({
  className,
  ...props
}: React.ComponentProps<"span">) => (
  <span
    aria-hidden
    className={cn("flex min-w-7 justify-center", className)}
    data-slot="pagination-ellipsis"
    {...props}
  >
    <MoreHorizontalIcon className="size-5 sm:size-4" />
  </span>
);

export {
  Pagination,
  PaginationContent,
  PaginationLink,
  PaginationItem,
  PaginationPrevious,
  PaginationNext,
  PaginationEllipsis,
};
