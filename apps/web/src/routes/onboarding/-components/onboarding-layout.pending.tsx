import type { ReactNode } from "react";

import { BrandGlass } from "@/components/brand-glass";

export const OnboardingLayoutShell = ({
  children,
  preview,
}: {
  children: ReactNode;
  preview: ReactNode;
}) => (
  <div className="flex h-dvh overflow-hidden" data-slot="onboarding-layout">
    {/* Left: form. overflow-y-auto so tall steps (AI provider/model
        picker, invite form) stay scrollable on short viewports
        instead of clipping the footer controls. */}
    <div className="flex w-full flex-col overflow-y-auto px-6 pt-[8svh] pb-10 md:w-1/2 md:px-12 md:pt-[10svh] lg:px-20">
      <div
        className="relative mx-auto flex min-h-0 w-full flex-1 flex-col"
        style={{ maxWidth: 460 }}
      >
        {children}
      </div>
    </div>

    {/* Right: preview — matches left column's vertical padding so the
        floating Theme/Language buttons (top-4) and the back arrow
        have breathing room above the card. */}
    <div className="bg-muted relative hidden items-center justify-center overflow-hidden px-6 pt-[10svh] pb-10 md:flex md:w-1/2">
      {/* The landing hero SVGs are the source of truth for these rays;
          onboarding only lowers their opacity. */}
      <BrandGlass />
      <div className="relative z-10 flex h-full w-full items-center justify-center">
        {preview}
      </div>
    </div>
  </div>
);
