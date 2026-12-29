import { DottedDetail } from "@stll/ui/dotted-detail";

/** Keep the control's accessible description available with the card closed. */
export const DictationDetail = ({
  descriptionId,
  detail,
  title,
}: {
  descriptionId?: string | undefined;
  detail: string;
  title: string;
}) => (
  <>
    <DottedDetail detail={detail} title={title}>
      {title}
    </DottedDetail>
    {descriptionId && (
      <span hidden id={descriptionId}>
        {detail}
      </span>
    )}
  </>
);
