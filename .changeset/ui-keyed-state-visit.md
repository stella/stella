---
"@stll/ui": minor
---

`useKeyedState` setters stay stable for one continuous visit to a key. Changing the key creates a new setter and retires earlier setters, even when returning to the same key. Include the setter in subscription dependencies so listeners follow key changes. Pass `[key, stableRef]` to reset when either the record or its resource reference changes.
