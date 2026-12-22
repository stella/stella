# Structure

## Folders

```
SKILL.md
references/<general>/<general>-index.md
references/<topic>/<topic>-index.md
references/<topic>/<topic>-gotchas.md
references/<topic>/<topic>-case-law.md
references/<topic>/<topic>-checklist.md
references/<topic>/<topic>-outline.md
```

- One skill per procedure or field; one folder per remedy, institute or stage.
  Do not make a separate skill for each remedy.
- `<general>` holds what every topic needs: which route applies, deadlines and
  service, fees, representation.
- Folder and file names are in the language of the skill, lowercase ASCII with
  hyphens, no diacritics. Translate the endings (`index`, `gotchas`,
  `case-law`, `checklist`, `outline`) too.
- Every file name is unique in the whole skill, so it starts with its folder's
  name.
- Leave a file out when a topic has nothing for it. Never save an empty one.

## SKILL.md

Frontmatter: `name` (lowercase, hyphens), `description` (what it does and when
to use it, one line, at most 200 characters, in the language of the skill) and
`metadata` with `stella-display-name`.

Body, at most about 250 lines: the role, the hard rules, a table of files and
when to read each one, the steps of the work, and what the output looks like.
Every path in the table must exist. Tell the skill to keep its file names and
steps out of anything written for a client.

## The files

- **Index**: a table of situation, remedy, deadline and when it starts, where
  to file, fee, effect, and what must come first.
- **Gotchas**: numbered points where cases are lost, each with its support. End
  with where the current law differs from the books used.
- **Case law**: court, reference, date, paragraph, a short verbatim quote, and
  one sentence on what follows from it.
- **Checklist**: what to check before filing or sending.
- **Outline**: the parts of the document and the relief sought, with gaps
  marked for completion.
