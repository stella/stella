---
"@stll/money": minor
---

Add `tryToExactMinorUnits`, which declines an amount with a non-zero digit past the currency's exponent instead of rounding it, and `subtractCents` and `negateCents`, which keep the same single-currency compile-time guarantee as `addCents`. A negated zero stays positive zero.
