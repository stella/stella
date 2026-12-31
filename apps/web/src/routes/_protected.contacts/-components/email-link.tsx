import { BidiText } from "@stll/ui/bidi-text";

import { pageStays } from "@/lib/account/page-stays";

export const EmailLink = ({ address }: { address: string }) => (
  <a
    className="hover:text-foreground min-w-0 break-all hover:underline"
    href={`mailto:${address}`}
    onClick={() => pageStays("other-app")}
  >
    <BidiText direction="ltr">{address}</BidiText>
  </a>
);
