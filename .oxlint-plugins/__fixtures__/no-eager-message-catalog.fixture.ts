/* oxlint-disable import/no-duplicates -- fixture: each import form stands on its own line */

// Passive regression fixture for
// `no-eager-message-catalog/no-eager-message-catalog`: every load of a web
// message catalog other than the English shell is reported once.

// oxlint-disable-next-line no-eager-message-catalog/no-eager-message-catalog -- a domain catalog imported eagerly
import billing from "../../apps/web/src/i18n/namespaces/en/billing.json";
// oxlint-disable-next-line no-eager-message-catalog/no-eager-message-catalog -- another locale's domain catalog
import csCore from "../../apps/web/src/i18n/namespaces/cs/core.json";
// expect-clean: no-eager-message-catalog/no-eager-message-catalog
import shell from "../../apps/web/src/i18n/namespaces/en/core.json";

// oxlint-disable-next-line no-eager-message-catalog/no-eager-message-catalog -- a dynamic import outside the generated loaders
const pendingCatalog = import("../../apps/web/src/i18n/namespaces/de/chat.json");

export { billing, csCore, pendingCatalog, shell };
