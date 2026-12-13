`main-history.json` contains public main ancestry and the API fields used for recording selection. Commit SHAs, their ordering and commit times (`committed`, epoch seconds) preserve the candidate walk, and `created_at` preserves when each recording run started; run and artifact identifiers are stable synthetic values.

The replay proves that selection chooses the nearest ancestor with an accepted recording. Tests run offline.
