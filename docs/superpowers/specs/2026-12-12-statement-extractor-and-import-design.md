# Statement extractor and statement import

## Problem

Bank statements arrive as PDFs. Today they reach the ledger through
hand-written parsers that were built for the old `Accounts` application:

- `PDF-Statement-Extractor-NodeJS` holds one JavaScript class per bank,
  with column positions as constants, chosen with `-f`.
- `PDF-Statement-Extractor` (PHP) still holds the only parsers for the
  Amazon/Pulse and Nationwide Select credit cards.
- Neither clips to a tax year. That is done by hand, and has gone wrong in
  both directions.
- The Node version does not check balances. `Accounts` did that on import.
- ledger-project has no way to import a statement. Its only import
  replaces the whole database.
- A layout change means editing code, and measuring new column positions
  without seeing them.

## Goals

- One program reads every supported statement, driven by a configuration
  file kept beside the statements, with no format flag.
- A visual editor writes that configuration.
- The extractor checks balances and clips to a tax year or date range.
- ledger-project imports the result into one account, showing a preview
  first, without duplicating records typed in by hand.
- Monthly use is as easy as yearly use.

## Non-goals

- No automatic linking of transfers between accounts. Linking stays in the
  ledger UI.
- No categorising or description rewriting.
- No investment or ISA-wrapper statements. Only `asset` and `liability`
  accounts.
- No OCR. The PDFs must contain text.
- No YAML input and no `.resume` marker.
- No matching of one typed line against several statement rows, or the
  reverse.

## Overview

```
statement folder            extractor                 ledger-project
  *.pdf            ──►  read, check, clip   ──►   preview, reconcile, write
  statements.json  ◄──  editor
```

The extractor knows about PDFs and nothing about the ledger. The ledger
knows nothing about PDFs. They meet at one JSON file.

## The extractor

It grows out of `PDF-Statement-Extractor-NodeJS`, in three parts:

- **Core:** PDF text to rows, using pdf.js, the same code for both front
  ends. It takes PDF bytes and a layout, and returns rows, balance checks
  and warnings.
- **CLI:** `extract`.
- **Editor:** `extract edit <folder>`, a local web server.

pdf.js stays. The PHP library returns scrambled text for Lloyds, Bank of
Scotland and Halifax current account statements, whose fonts have a custom
encoding and no Unicode map.

### Command line

```
extract <folder> --tax-year 2025          # 6 April 2025 to 5 April 2026
extract <folder> --from 2026-11-01 --to 2026-11-30
extract <file.pdf>...                     # just these statements
extract <folder> --tax-year 2025 -o out.json
extract <folder> --tax-year 2025 --csv    # old column layout, for comparison
```

`--tax-year 2025` means the year that starts in 2025. Without `-o` the
result goes to standard output, and nothing else does: pdf.js warnings go
to standard error.

Given a folder, the extractor reads the statements in it that the
configuration accepts, in filename-date order. With a period, it reads from
the last statement dated before it to the first one dated after it.

### Configuration

`statements.json` sits in the account's statement folder. The extractor
looks for it in the folder of each input file.

```json
{
  "version": 1,
  "accountType": "asset",
  "currency": "GBP",
  "files": "^\\d{4}-\\d{2}(-\\d{2})?([+_-].*)?\\.pdf$",
  "exclude": "Annual|StatementOfFees",
  "layouts": [
    {
      "from": "2017-06",
      "yTolerance": 10,
      "columns": {
        "date":        [45, 82.7],
        "description": [82.7, 250],
        "out":         [250, 311],
        "in":          [311, 360],
        "balance":     [360, 420]
      },
      "cropToColumns": true,
      "start": { "header": ["Date", "Description", "£Out", "£In", "£Balance"] },
      "date": { "format": "DD MMM", "year": "year-row", "repairSpacing": true },
      "amounts": "in-out",
      "continuation": "after"
    }
  ]
}
```

That is the Nationwide FlexAccount. Lloyds Club Lloyds differs like this:

```json
{
  "from": "2020-11",
  "columns": {
    "date":        [0, 100],
    "type":        [100, 130],
    "description": [130, 350],
    "out":         [350, 410],
    "in":          [410, 480],
    "balance":     [480, null]
  },
  "start": { "text": "STATEMENT OPENING BALANCE" },
  "end":   { "text": "STATEMENT CLOSING BALANCE" },
  "date": { "format": "DD MMM YY" },
  "amounts": "in-out",
  "continuation": "after",
  "overdrawnSuffix": "OD"
}
```

Column positions are PDF coordinates from the left edge of the page. A word
belongs to a column by the position of its left edge, as now.

**Layout versions.** Each layout has only a `from`. It applies until the
next one starts, so there are no gaps or overlaps. The version is chosen by
the first date in the filename, compared by month when the filename has no
day. A statement older than the first `from` is an error when named
directly. A folder run skips it with a warning.

Known splits:

- Amazon/Pulse: the 2024-03-08 statement is the first without "What's
  happened this month?". The `Ref` column went at the same time.
- Nationwide Select: none needed, although the page moved with 2024-10. One
  wide date column, cut back to the date itself, covers every year. A start
  marker that names a balance column only counts where there is an amount.
- Nationwide FlexAccount: none needed. The page content moved in May and
  November 2024, and second pages sit further right again. The old date
  column was too narrow for that and dropped rows. One wider column covers
  all of it.

**Markers.** `start`, `pageEnd` and `end` each match either a text found in
a row or a header row. `start` may be a list. A `start` or `end` text marker
records the balance printed on its row, from the column its `balance` names.
`pageEnd` stops reading until the next `start` match or the next page.
`ignore` names lines to skip, such as a page header inside the table.

**Named options.** Bank quirks are options built into the extractor, not
code stored beside the statements:

| Quirk | Option | Used by |
|---|---|---|
| Year on its own row | `date.year: "year-row"` | Nationwide current |
| Year from the statement date or period | `date.year: "statement-date"` | Santander, Clarity |
| Year on some dates only, rolling over in December | `date.year: "carried"` | RBS, Virgin Money |
| Letters spaced apart | `date.repairSpacing` | Nationwide current |
| Other text in the same item as the date | `date.ignorePrefix`, `date.ignoreSuffix` | HSBC, First Direct, Clarity, RBS |
| Signed single amount, or `CR` suffix | `amounts: "signed"`, `"cr-suffix"` | Chase, Clarity |
| One amount, printed as what is added to the debt | `amounts: "signed-owed"` | Amazon/Pulse |
| Foreign amount on the next row | `exchangeRow` | Clarity |
| Description lines before the amount | `continuation: "before"` | HSBC, First Direct, RBS, Virgin Money |
| Small-font detail lines | `continuationMaxHeight` | Revolut |

No bank needed code of its own.

A line whose date cannot be read, and which has no amount, ends the table.
Where the layout has an `end` marker it is only skipped, since adverts and
notes appear inside some tables. Lines made only of single characters are
decoration and are ignored.

A folder can need several layouts that alternate, where statements were
downloaded sometimes as PDFs and sometimes printed from the website.

### Amounts

Every amount is a decimal string in the ledger's canonical form, from the
moment it is read off the page to the moment it is stored: `"-42.5"`,
`"0.07"`, `"100"`. Never a floating point number, and never an integer count
of pence.

- The printed text is turned into that string directly: currency symbols and
  thousands separators are removed, and the sign is applied. It does not
  pass through a number on the way.
- The extractor only ever adds and compares, which it does exactly with a
  small module over `BigInt`. The import uses `App\Money\Decimal`.
- This covers rows, foreign amounts, printed balances, both ends of the
  period, and the `--csv` output.

Column positions and tolerances in `statements.json` are page measurements,
not amounts, and stay JSON numbers.

The old parsers output integer pence (`fixNumber` multiplies by 100), so the
comparison against them converts their output first.

### Rules every layout follows

- Amounts use the ledger's sign: money in is positive, money out is
  negative. On a card, a purchase is negative and the balance is negative
  while money is owed.
- A foreign amount has the same sign as the amount it belongs to. The
  current Clarity parser does not do this.
- A balance is recorded only where the statement prints one. The current
  Nationwide parser records 0 for a bare year row, which breaks the check
  on the 2019-01 and 2020-01 statements.

### Checking and clipping

In this order:

1. Read every selected statement.
2. Check each printed balance against the running total, across statement
   boundaries too. A missing month shows up here. A failure stops the run,
   naming the statement, the row and the difference.
3. Clip by **transaction date**, not statement date.
4. Compute `openingBalance` (before any transaction in the range) and
   `closingBalance` (after all of them).

A statement that yields neither a row nor a balance is an error, and so is a
row with an amount and an unreadable date. Silently returning less is how a
changed layout would otherwise slip through. A quiet month, which still prints
a balance, is a warning.

Card statements do not always list rows in date order, so clipping filters
rows rather than cutting the list at one point.

If the statements read do not reach both ends of the requested range, the
extractor says so and reports the period it did cover.

### Output

```json
{
  "version": 1,
  "currency": "GBP",
  "accountType": "asset",
  "period": { "from": "2025-04-06", "to": "2025-04-30" },
  "openingBalance": "100",
  "closingBalance": "57.5",
  "rows": [
    { "date": "2025-04-08", "description": "CARD PAYMENT", "amount": "-42.5" }
  ]
}
```

`rows` keep statement order. A row may also carry `exchangeAmount` and
`exchangeCurrency`.

`period` is the requested range narrowed to the first and last transaction
dates actually read. A quiet stretch at either end is therefore left out,
which only means the import checks a little less.

### Editor

`extract edit <folder>` serves a page that:

- lists the folder's statements and renders one, page by page;
- draws the column boundaries over it, to be added, dragged and removed;
- edits markers and options;
- shows the extracted rows and balance checks, updating as things move;
- runs the current configuration over every statement in the folder and
  lists those that fail;
- saves `statements.json` into the folder, and can start a new layout
  version at the statement on screen.

The server listens on localhost only and reads and writes nothing outside
the folder it was given.

The two Claude.ai prototypes are references for the interface only. The
column marker's dragging and PDF coordinates work. The data extractor's
column assignment does not, and its code is not reused.

## Statement import in ledger-project

A button on an `asset` or `liability` account's page takes an extractor
output file, shows what would change, and applies it on confirmation.

### Endpoints

- `POST /api/accounts/{id}/import/preview`, body: the file. Writes nothing.
  Returns the plan and a hash of it.
- `POST /api/accounts/{id}/import`, body: the file and that hash. Rebuilds
  the plan inside one transaction, refuses if it no longer matches the
  hash, then applies it.

The matching lives in a new `StatementImportService`, on the server, like
the rest of the ledger's write rules.

### Refused outright

- Wrong account type, currency or file version.
- `accountType` in the file disagreeing with the account's.
- An unknown exchange currency.
- A period outside the active database's tax year. On a blank database the
  year follows from the earliest date, as for any other write.
- An account balance before `period.from` that differs from
  `openingBalance`. The account's own opening balance counts towards it.

### Matching

Candidates are this account's lines dated within 5 days of the period.

- A row and a line can match only if their amounts are equal and their
  dates are at most 5 days apart.
- Each line matches at most one row, so two identical purchases stay two.
- Within one amount, rows and lines are paired in date order, choosing the
  most pairs first and then the smallest total date difference.
- Descriptions are never compared.

This gives four groups:

| Group | Result |
|---|---|
| Matched | Line keeps its description, tags, links and exchange tag. Takes the bank's date. |
| Matched, line has no exchange tag but the row does | Also gains the tag. |
| Row with no line | Added as a standalone line. |
| Line inside the period with no row | Flagged, left alone. |

The import never deletes a line, links or unlinks, or changes an amount.

A line dated up to 5 days outside the period can be matched, but is never
flagged.

Lines dated in the period are matched first. A line dated before the period is
matched only as far as the balance before `period.from` exceeds
`openingBalance`: the fewest such lines that pair with unmatched rows and add up
to the difference. Without this, last month's identical payment, already
imported, would be taken for this month's and moved. Lines dated after the
period can take the rows still unmatched.

### Order within a day

On each date the import touches, lines of this account are given `order`
values: statement rows first in statement order, then flagged lines in
their previous order. Only `order` changes, and only on this account.

### Balances
The balance before `period.from`, after the planned changes, must equal
`openingBalance`; otherwise the import is refused. Every row is then in the
account and every other line in the period is flagged, so the balance at the end
of `period.to` is `closingBalance` plus the flagged total without a further
check. A payment typed in but not yet on a statement therefore does not block the
import. Flagged lines are listed with their total, so that a typo is noticed.

### Preview

Rows added, rows matched (showing any date change), lines flagged, opening
and closing balances, and any reason for refusal. Matched rows are
collapsed by default. Importing the same file twice shows nothing to add.

No database migration is needed.

## Testing

- **Against the old parsers.** For each bank, the new configuration must
  give the same rows as the old parser on every statement in its folder,
  apart from differences listed and explained. For Nationwide FlexAccount
  the old parser drops second-page rows on 2025-05, 2025-12, 2026-04 and
  2026-05. Lloyds is identical.
- **Balances.** Every statement folder must pass the balance check.
- **Private data stays out of git.** These comparisons run against the
  statement folders on this machine. Committed tests use made-up
  statements.
- **Import.** PHPUnit tests cover: identical amounts on one day, a typed
  line a few days off, a linked transfer typed in early, a pending line, a
  repeat import, a wrong opening balance, and a stale plan hash.

## Order of work

1. Extractor core and CLI, with balance checks and clipping, for
   Nationwide FlexAccount and Lloyds. Lloyds covers the awkward fonts.
2. Import in ledger-project. This can be built alongside step 1 from
   made-up files.
3. Remaining Node parsers as configurations.
4. The editor.
5. Amazon/Pulse and Nationwide Select, replacing the PHP extractor.

The editor comes after the configurations because the existing constants
are enough to write those by hand, and they settle what the editor has to
be able to express.

## Decisions

- **5 days** as the matching window.
- **JSON** between the two programs instead of the old CSV, because the
  import needs the period and both balances.
- **The bank's date wins** over the typed one on a matched line.
- **A wrong opening balance blocks** the import, with no override.
- **Amounts are decimal strings** everywhere, never floats or integer pence.
