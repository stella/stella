// Passive regression fixture for `no-stretched-button/no-stretched-button`.

import { Button } from "@stll/ui/button";
import { ButtonFace } from "@stll/ui/control-face";
import { cn } from "@stll/ui/utils";

const label = "Export";

export const _flexColumn = () => (
  <div className="flex flex-col gap-3">
    {/* oxlint-disable-next-line no-stretched-button/no-stretched-button */}
    <Button>{label}</Button>
  </div>
);
export const _classHelper = ({ className }: { className: string }) => (
  <div className={cn("grid gap-2", className)}>
    {/* oxlint-disable-next-line no-stretched-button/no-stretched-button */}
    <Button>{label}</Button>
  </div>
);
export const _responsiveAlignment = () => (
  <div className="flex flex-col md:items-start">
    {/* oxlint-disable-next-line no-stretched-button/no-stretched-button */}
    <ButtonFace size="sm" variant="outline" />
  </div>
);

// expect-clean: no-stretched-button/no-stretched-button
export const _allowed = () => (
  <>
    <div className="flex flex-col items-start">
      <Button>{label}</Button>
    </div>
    <div className="flex flex-col">
      <Button className="w-full">{label}</Button>
      <Button className="self-start">{label}</Button>
      <Button size="row">{label}</Button>
    </div>
    <div className="grid justify-items-start">
      <Button>{label}</Button>
    </div>
  </>
);
