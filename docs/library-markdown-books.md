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

## Links to the law

- **An act or its provision:** an ordinary link to its ELI address. The part
  after `#` names the provision, as the official portal writes it.
- **The text of one day:** the same link with the date the ELI has for it, such
  as `/eli/cz/sb/2090/12/2090-01-01#par_1`.
- **A short key:** `[@lode, § 2 odst. 1]`, where `lode` is an `id` in
  `references`. A key with a dated address means the text of that day.
- **A decision:** a link to its ECLI, `[label](ecli:ECLI:...)`.

A link without a date means the text on the day in `law-as-of`. Without that
field it means the text of the day of the import.

A heading that names a provision, such as `# § 2 Posádka`, makes its section
the commentary on that provision of the act in `comments-on`. A link in the
heading takes precedence.

A stated link is never changed. One that cannot be found stays in the book as
written.

## Check the file before the import

```bash
stella library import --file book.md --dry-run --json
```

`files[].statedLinks` counts the links stated, found, not found and not checked,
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

The report never blocks the import. HTML in the file is read as text and images
are not loaded.
