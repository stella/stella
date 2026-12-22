# Write a book for the library in Markdown

A commentary, a monograph or a manual can be imported into the library as one
Markdown file (`.md` or `.markdown`). Any Markdown file works as it is. The
fields and links below are optional; they let the author say which act,
provision or decision a passage means, so that nothing has to be guessed.

The format uses existing standards only: Markdown with footnotes and tables,
YAML front matter with [CSL](https://citationstyles.org/) field names, citation
keys as written by Zotero and Pandoc, ELI addresses for legislation and ECLI for
decisions. The file stays readable in any editor.

The import dialog offers instructions for an AI agent that turns a PDF, Word or
other source into such a file. They state the same rules and limits.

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

| Field         | Meaning                                                      | Value                                                                                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`       | The title of the book                                        | Text of up to 512 characters                                                                                                                                                                                                                 |
| `author`      | The authors                                                  | A name of up to 256 characters, or `family` and `given`; a list for several, up to 32                                                                                                                                                        |
| `edition`     | The edition                                                  | Text of up to 128 characters                                                                                                                                                                                                                 |
| `issued`      | The year or day of publication                               | `YYYY`, `YYYY-MM` or `YYYY-MM-DD`, from 1400 to 2100                                                                                                                                                                                         |
| `publisher`   | The publisher                                                | Text of up to 160 characters                                                                                                                                                                                                                 |
| `ISBN`        | The ISBN                                                     | 10 or 13 digits with a correct check digit                                                                                                                                                                                                   |
| `language`    | The language                                                 | A code such as `cs` or `de`, up to 16 characters                                                                                                                                                                                             |
| `law-as-of`   | The day of the law the book describes                        | `YYYY-MM-DD`                                                                                                                                                                                                                                 |
| `comments-on` | The act a commentary explains                                | The address of the act                                                                                                                                                                                                                       |
| `references`  | Sources with a short key, as Zotero exports them in CSL form | A list of `id` (required, each only once), `type`, `title` and `URL` or `ECLI`; the key and the title have up to 1024 characters, the address up to 2048; for the law, `type` is `bill`, `legal_case`, `legislation`, `regulation`, `treaty` |

`law-as-of` and `comments-on` are the two fields that CSL does not have. Other
tools ignore them.

The block between the two `---` lines counts as front matter only if it reads as
at least one of these fields. Any other text between two rules stays in the book.
A field that is present is used as written or reported with its line before the
import, also when it is empty, too long or given twice. The same holds for every
source in `references`. Nothing is guessed in place of a reported field:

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

The addresses that are understood. Where the target is only kept, no text is held
to check it against:

| Source                        | Named as                       | Address                                     | One provision                                                                    | The text of one day                                    | Target            |
| ----------------------------- | ------------------------------ | ------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------- |
| Czech act                     | zákon č. 12/2090 Sb.           | `https://www.e-sbirka.cz/eli/cz/sb/2090/12` | § 2 odst. 1 písm. a): `#par_2-odst_1-pism_a`                                     | `https://www.e-sbirka.cz/eli/cz/sb/2090/12/2090-01-01` | Looked up         |
| Slovak act                    | zákon č. 34/2090 Z. z.         | `https://www.slov-lex.sk/eli/sk/zz/2090/34` | § 2 ods. 1 písm. a): `#paragraf-2.odsek-1.pismeno-a`                             | `https://www.slov-lex.sk/eli/sk/zz/2090/34/20900101`   | Looked up         |
| EU act; `reg`, `dir` or `dec` | Regulation (EU) 2090/1         | `http://data.europa.eu/eli/reg/2090/1/oj`   | Article 6(1)(f): `#art_6.par_1.pt_f`; recital 47: `#rct_47`; Annex IV: `#anx_IV` | `http://data.europa.eu/eli/reg/2090/1/2090-01-01`      | Kept, not checked |
| Decision with an ECLI         | ECLI:CZ:NS:2090:1.TDO.1.2090.1 | `ecli:ECLI:CZ:NS:2090:1.TDO.1.2090.1`       |                                                                                  |                                                        | Looked up         |

The address of an EU act has the full year first. In numbers from before 2015, directives put the year first ("93/13/EHS": `http://data.europa.eu/eli/dir/1993/13/oj`) and regulations put it second ("Regulation (EEC) No 1408/71": `http://data.europa.eu/eli/reg/1971/1408/oj`).

The address of an act in another official ELI portal is kept too.

A link without a date means the text on the day of the law of the edition. A new
edition takes that day from `law-as-of`, and the person importing the book may
change it. A file added to an existing edition uses the day of that edition, not
its own `law-as-of`. Where there is no day, it is the day of the import.

A heading that names a provision, such as `# § 2 Posádka`, makes its section
the commentary on that provision of the act in `comments-on`. The field of a file
decides for the sections of that file, also where the edition or the work is
about another act. A link in the heading takes precedence.

Text set as code, inline or in a block, is never read as a citation.

A stated link is never changed. One that cannot be found stays in the book as
written.

## Limits

| What                                                        | Limit     | Past it                                                         |
| ----------------------------------------------------------- | --------- | --------------------------------------------------------------- |
| Size of one Markdown file                                   | 5 MB      | The file is refused; split the book into several files          |
| Files in one import                                         | 100       | The import is refused                                           |
| Lists, quotes and formatting inside one another             | 48 levels | The file is refused                                             |
| Sources in `references`                                     | 10000     | Further sources are not used; the check names the first of them |
| Fields and sources the check lists as unusable for one file | 200       | Correct the listed ones and check again                         |
| Links the check lists for one file                          | 200       | `truncated` is true; correct the listed ones and check again    |

## Check the file before the import

This needs stella 9.16.0 or newer; `stella --version` prints yours and
`stella update` updates it.

```bash
stella library import --file book.md --dry-run --json
```

The links are checked for the edition the command imports into, so pass
`--edition-id` or `--work-id` to the check as well. `files[].frontMatterProblems`
names the fields that cannot be used. `files[].statedLinks` counts the links
stated, found, not found and not checked, and lists the last two with the line,
the text and the reason:

| Reason                   | What to do                                                    |
| ------------------------ | ------------------------------------------------------------- |
| `act_not_held`           | Check the address; the act may be missing from the database   |
| `no_text_on_date`        | Check the date; there is no text of the act for that day      |
| `provision_not_found`    | Check the provision and the day                               |
| `decision_not_held`      | Check the ECLI; the decision may be missing from the database |
| `address_not_understood` | Use the address from the official portal                      |
| `reference_not_found`    | Add the key to `references`, or correct it                    |
| `not_checked`            | Nothing; no text is held to check this source against         |

Links that were not found do not block the import; a file that cannot be read
does. After the import, the command prints the counts of what was stored. HTML in the file is read as text and images
are not loaded.
