# @stll/money

Branded minor-unit monetary values and exact billing arithmetic for Stella.

The package keeps money in integer minor units, rejects fractional cents, and
separates totals by currency so incompatible amounts cannot be combined.

```ts
import { cents, MoneyTotals } from "@stll/money";

const totals = new MoneyTotals();
totals.add("EUR", cents(1250));
```

`@stll/money/cents` holds the amount type and its constructors alone, for code
that mints an amount and formats nothing. `@stll/money/display` holds
`formatMoneyCents` alone, for code that shows an amount and reads none.

Public API changes require a changeset.
