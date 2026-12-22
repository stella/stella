# Write a book for the library in Markdown

A commentary, a monograph or a manual can be imported into the library as one
Markdown file (`.md` or `.markdown`). Any Markdown file works as it is. The
fields and links below are optional; they let the author say which act,
provision or decision a passage means, so that nothing has to be guessed.

The format uses existing standards only: Markdown with footnotes and tables,
YAML front matter with [CSL](https://citationstyles.org/) field names, citation
keys as written by Zotero and Pandoc, ELI addresses for legislation and ECLI for
decisions. The file stays readable in any editor.

## Complete example

The act, the decision, the people and the publisher are invented.

```markdown
---
title: Zákon o fiktivních lodích. Komentář
author:
  - { family: Vymyšlená, given: Jana }
edition: 2. vydání
issued: 2091
publisher: Vzorové nakladatelství
language: cs
law-as-of: 2091-01-01
comments-on: https://www.e-sbirka.cz/eli/cz/sb/2090/12
references:
  - id: lode
    type: legislation
    title: zákon o fiktivních lodích
    URL: https://www.e-sbirka.cz/eli/cz/sb/2090/12
  - id: lode-puvodni
    type: legislation
    title: zákon o fiktivních lodích, původní znění
    URL: https://www.e-sbirka.cz/eli/cz/sb/2090/12/2090-01-01
---

# Úvod

Kniha popisuje [zákon o fiktivních lodích](https://www.e-sbirka.cz/eli/cz/sb/2090/12).

# § 1 Plavidla

Plavidlo je loď, viz [§ 2 odst. 1](https://www.e-sbirka.cz/eli/cz/sb/2090/12#par_2-odst_1).
Dříve platilo jiné vymezení [@lode-puvodni, § 1].[^1]

# § 2 Posádka

Posádka má kapitána [@lode, § 2 odst. 1]. Soud to potvrdil v
[rozsudku o prázdné lodi](ecli:ECLI:CZ:NS:2090:1.TDO.1.2090.1).

[^1]: Srov. [nařízení o plavidlech](http://data.europa.eu/eli/reg/2090/1/oj).
```

## The front matter

| Field         | Meaning                                                     |
| ------------- | ----------------------------------------------------------- |
| `title`       | The title of the book                                       |
| `author`      | Names, or `family` and `given`                              |
| `edition`     | The edition                                                 |
| `issued`      | The year or day of publication                              |
| `publisher`   | The publisher                                               |
| `ISBN`        | The ISBN                                                    |
| `language`    | The language, such as `cs` or `de`                          |
| `law-as-of`   | The day of the law the book describes, `YYYY-MM-DD`         |
| `comments-on` | The address of the act a commentary explains                |
| `references`  | Sources with a short key, as exported by Zotero in CSL form |

`law-as-of` and `comments-on` are the two fields that CSL does not have. Other
tools ignore them.

The block between the two `---` lines counts as front matter only if it reads as
at least one of these fields. Any other text between two rules stays in the book.
A field that cannot be used is reported with its line before the import, and
nothing is guessed in its place:

- With an unreadable `law-as-of`, links without a date of their own are not
  checked until the edition is given a day of the law.
- With an unreadable `comments-on`, headings are not linked to any act until the
  file is corrected.

## Links to the law

- **An act or its provision:** an ordinary link to its ELI address. The part
  after `#` names the provision, as the official portal writes it.
- **The text of one day:** the same link with the date the ELI has for it, such
  as `/eli/cz/sb/2090/12/2090-01-01#par_1`.
- **A short key:** `[@lode, § 2 odst. 1]`, where `lode` is an `id` in
  `references`. A key with a dated address means the text of that day.
- **A decision:** a link to its ECLI, `[label](ecli:ECLI:...)`.

A link without a date means the text on the day of the law of the edition. A new
edition takes that day from `law-as-of`, and the person importing the book may
change it; a file added to an existing edition uses the day of that edition.
Where neither states a day, it is the day of the import.

A heading that names a provision, such as `# § 2 Posádka`, makes its section
the commentary on that provision of the act in `comments-on`. The field of a file
decides for the sections of that file, also where the edition or the work is
about another act. A link in the heading takes precedence.

Text set as code, inline or in a block, is never read as a citation.

A stated link is never changed. One that cannot be found stays in the book as
written.

## Check the file before the import

```bash
stella library import --file book.md --dry-run --json
```

A Markdown file may have up to 5 MB. Split a longer book into several files and
import them together.

The links are checked for the edition the command imports into, so pass
`--edition-id` or `--work-id` to the check as well. `files[].frontMatterProblems`
names the fields that cannot be used. `files[].statedLinks` counts the links stated, found, not found and not checked,
and lists the last two with the line, the text and the reason:

| Reason                   | What to do                                                    |
| ------------------------ | ------------------------------------------------------------- |
| `address_not_understood` | Use the address from the official portal                      |
| `reference_not_found`    | Add the key to `references`, or correct it                    |
| `provision_not_found`    | Check the provision and the day                               |
| `no_text_on_date`        | Check the date; there is no text of the act for that day      |
| `act_not_held`           | Check the address; the act may be missing from the database   |
| `decision_not_held`      | Check the ECLI; the decision may be missing from the database |
| `not_checked`            | Nothing; no text is held to check this source against         |

Links that were not found do not block the import; a file that cannot be read
does. After the import, the command prints the counts of what was stored. HTML in the file is read as text and images
are not loaded.
