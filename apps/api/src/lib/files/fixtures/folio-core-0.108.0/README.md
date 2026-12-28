# Room with a recorded undo

Generated with `@stll/folio-core` 0.108.0 and `@stll/docx-core` 0.65.0 using sample text only.

The seed has one paragraph with two deletions ("a" and "c") separated by an insertion ("b"). Rejecting the insertion combined the deletions into "ac". The second batch undoes that decision using "ac" as its expected content. The original authority reopened this Yjs state at revision 2.

An editor that keeps the deletions separate cannot replay that undo. The stored room must remain untouched.
