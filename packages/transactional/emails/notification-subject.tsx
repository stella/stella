import type { NotificationKind } from "@stll/api-contract/notifications";

import type { SupportedLang } from "../i18n/translate";
import { pushAlertBody } from "../push/push-alert";

/** A notification email's subject: the kind's headline, naming nothing. */
export const subject = (lang: SupportedLang, kind: NotificationKind) =>
  pushAlertBody(lang, kind);
