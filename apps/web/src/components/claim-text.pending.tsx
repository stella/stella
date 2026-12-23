import { BRAND_CLAIM } from "@stll/brand/claim";

import { PendingTextBar, useIntlMounted } from "@/components/pending-text";
import { useMessageLocale } from "@/i18n/message-locale";

const Claim = () => BRAND_CLAIM[useMessageLocale()];

/** The brand's claim in the reader's language, and a bar until that is
 *  known. */
export const ClaimText = () =>
  useIntlMounted() ? <Claim /> : <PendingTextBar className="w-72" />;
