import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";

/** The screen while the organization's providers load. */
export const SsoScreenPending = () => (
  <div aria-hidden="true" className="flex w-full max-w-md flex-col gap-7">
    <div className="flex flex-col gap-2.5">
      <FaceLabelPending className="w-32" />
      <FaceLabelPending className="h-9 w-64" />
      <FaceLabelPending className="w-full" />
    </div>
    <ButtonFace className="w-full" size="lg" variant="default">
      <FaceLabelPending className="w-44" />
    </ButtonFace>
  </div>
);
