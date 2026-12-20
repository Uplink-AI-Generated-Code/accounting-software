# Trade import

## Problem

Investment platforms hold cash and securities together. Their history has to
reach the ledger as trades, each with a cash side and a unit side, which the
statement import does not do: it takes `asset` and `liability` accounts only,
and never links.

Wealthify comes first. Its PDF statements cut units to two decimal places and
have changed layout several times, so a PDF extractor is a poor fit. Its
"Plan activity" CSV is complete and keeps four decimal places. Trading 212
follows.

## Goals

- One file format for investment history, whatever the platform.
- One small converter per platform, from its export to that format.
- ledger-project imports the format into an investment wrapper, showing a
  preview first.
- Importing the same file again, or a longer one, adds only what is new.

## Non-goals

- No prices, market values or price feed. Price stays derived.
- No linking to bank accounts. Deposits and withdrawals are linked in the
  ledger UI.
- No corporate actions: splits, mergers, transfers of securities between
  platforms.
- No capital gains calculation or tax reporting.
- No reading of PDFs for trades.

## Overview

```
platform export          converter                 ledger-project
  *.csv            ──►  read, map, clip    ──►   preview, reconcile, write
  trades.json
```

The converter knows about one platform and nothing about the ledger. The
ledger knows nothing about platforms. They meet at one JSON file.

## The trade file

All amounts, units and costs are decimal strings in the ledger's canonical
form, never numbers. The values here are made up.

```json
{
  "version": 1,
  "kind": "trades",
  "platform": "Wealthify",
  "plan": "GIA-000000",
  "currency": "GBP",
  "period": { "from": "2025-04-06", "to": "2025-04-30" },
  "opening": {
    "cash": "3.2",
    "holdings": [{ "instrument": "GB0000000001", "units": "12.5", "cost": "31.2" }]
  },
  "closing": {
    "cash": "1.7",
    "holdings": [{ "instrument": "GB0000000001", "units": "14.07" }]
  },
  "instruments": [
    { "id": "GB0000000001", "isin": "GB0000000001", "name": "Example Index Fund", "currency": "GBP" }
  ],
  "events": [
    { "id": "REF1", "date": "2025-04-08", "type": "deposit", "amount": "8", "description": "Direct Debit" },
    { "id": "REF2", "date": "2025-04-11", "type": "buy", "instrument": "GB0000000001",
      "units": "1.57", "amount": "-9.5", "description": "Buy 1.57 Example Index Fund" }
  ]
}
```

- `amount` is the change in the platform's cash, in `currency`.
- `units` is the change in the holding. It appears on `buy` and `sell` only.
- `events` are oldest first. Their order within a day is kept by the import.
- `id` is the platform's own reference, unique within the file.
- `opening` is the position before `period.from`, and `closing` the position
  after `period.to`. `cost` is the average cost of the units held, computed
  the way the ledger computes cost basis. A fund with no units is left out.
- An event may carry `exchangeAmount` and `exchangeCurrency`, the price side
  in another currency, with the same sign as `units`.

| Type | `amount` | `units` | Meaning |
|---|---|---|---|
| `buy` | negative | positive | Cash into units |
| `sell` | positive | negative | Units into cash |
| `deposit` | positive | | Money paid in by the holder |
| `withdrawal` | negative | | Money paid out to the holder |
| `dividend` | positive | | Income from a holding |
| `interest` | positive | | Interest on cash |
| `bonus` | positive | | Cashback and other platform rewards |
| `fee` | negative | | Platform or management charge |

## Converters

They live in the extractor repository, which already owns the decimal module,
the date range options and the clipping rules.

```
extract trades <folder> --tax-year 2025 -o out.json
extract trades <folder> --from 2025-04-06 --to 2025-04-30
```

`trades.json` in the folder names the platform and maps the export's
instrument names to instruments:

```json
{
  "version": 1,
  "platform": "wealthify",
  "instruments": {
    "Example Index Fund": "GB0000000001",
    "Example Index Fund (old name)": "GB0000000001"
  },
  "names": { "GB0000000001": "Example Index Fund" }
}
```

`names` is optional; without it an instrument takes the latest name in the
export. A name missing from `instruments` stops the run, listing every missing
name.

The converter always reads the whole history, since the opening position and
its cost depend on every earlier trade. The period only chooses which events
are written.

### Wealthify

The export has `Reference`, `Type`, `Date` (DD/MM/YYYY), `Amount` (unsigned),
`Portfolio Reference` and `Description`, newest first.

- Every `.csv` in the folder is read and merged by `Reference`. Wealthify
  renames funds in past activity, so the newest export's names win. A
  different date, type, amount or units under one reference is an error, as
  are two portfolio references.
- `Purchase` is `buy` and `Sale` is `sell`. Units and the fund name come from
  the description, "Buy 1.5700 shares of NAME".
- `Deposit` is `deposit`, except a description starting "Cashback", which is
  `bonus`.
- `Fee` and `Dividend` map to `fee` and `dividend`.
- Any other type, or a description that does not parse, is an error.

**Rounded units.** The export rounds units to four places, so selling a whole
holding can leave a thousandth of a unit, or go a thousandth below zero. When
a sale leaves a holding within 0.005 units of zero, the sale's units are
changed to take exactly the whole holding, and the run reports it. A holding
further below zero is an error.

**Dates.** The CSV date appears to be the settlement date. A quarterly
statement can include a trade that the CSV dates after the quarter ends, so
its closing figures need not equal the converter's.

**ISINs.** The export has none. They are filled into `trades.json` once, from
the valuation tables of the quarterly statements where those show them, and
by looking up the rest.

### Cost adjustments

A fund that accumulates reinvests its income, which raises the cost of the
holding; the equalisation inside that payment is capital handed back, which
lowers it. Neither moves cash or units, so they are events of their own:

```json
{ "id": "adjustment-GB0000000001-2025-04-30-1", "date": "2025-04-30", "type": "adjustment",
  "instrument": "GB0000000001", "amount": "0", "cost": "-0.26", "category": "equalisation",
  "description": "Equalisation (dividend)" }
```

`cost` is signed: positive adds to the cost basis, negative takes from it.
`amount` is `"0"`. `category` is `dividend`, `interest`, `foreignDividend`, `foreignInterest` or
`equalisation` and chooses the income account. UK and foreign income are
declared on separate pages of the return, so they get separate accounts. Equalisation is capital handed back, not income, so it has an account
of its own and never reduces the dividends or interest to declare. A fund paying out in cash adds nothing but its equalisation: the cash
arrives as an ordinary `dividend` event.

A cash `dividend` or `interest` event may carry the same `category` (`dividend`,
`interest`, `foreignDividend` or `foreignInterest`), saying what the platform's
plain "dividend" really was; it then goes to that category's account, shared with
the reinvested income of the kind. Without one it goes to the general dividends
and interest account.

The Wealthify converter reads every `Consolidated tax certificate*.pdf` in the
folder (the 2025/26 and 2024/25 layouts; others are skipped with a warning),
checks each schedule against its printed total, and writes one adjustment for
the gross payment and one for the equalisation. Income paid after a fund was
sold is dated the day before the sale, while it was still held, because the
ledger leaves the cost of an empty holding alone. The opening cost in the file
includes every earlier adjustment.

In the import an adjustment is one linked pair: a line on the fund with `0`
units and `cashValue` = `cost`, and a line on the income account of minus `cost`.
It matches a fund line with `0` units and the same `cashValue`, by date like a
trade; one that is already there but unlinked is listed for linking by hand.
The two income accounts are chosen at import, as for fees.

## Import in ledger-project

A button on an `investment-parent` account's page takes a trade file, shows
what would change, and applies it on confirmation.

### Endpoints

- `POST /api/accounts/{id}/trades/preview`, body: `{file, options}`. Writes
  nothing. Returns the plan and a hash of it.
- `POST /api/accounts/{id}/trades`, body: `{file, options, hash}`. Rebuilds
  the plan inside one transaction, returns `409` if it no longer matches the
  hash, then applies it.

The work is in a new `TradeImportService`. The amount-and-date matching moves
out of `StatementImportService` into a class both use.

### Accounts

| Role | Which account |
|---|---|
| Cash | The wrapper's `asset` subaccount in the file's currency. If there is none, one is created. If there are several, `options` names one. |
| Each instrument | The wrapper's `investment` subaccount whose symbol is (ISIN, currency). If there is none, it is created, with the symbol if that is missing too. |
| Fees | An `expense` account named in `options`. |
| Dividends and interest | An `income` account named in `options`, or `isa-income` when the target is an ISA. |
| Bonuses | An `income` account named in `options`. |

The fee and income accounts must be in the file's currency. The page
preselects the account that earlier imported lines of that kind are linked to,
so they are picked once and nothing new is stored.

A created symbol has the instrument's `ticker`, or its ISIN if it has none, the instrument's name, and 4
decimals. A created account takes the instrument's name, the wrapper as
parent, the wrapper's ISA kind if it has one, and `openingBalance` and
`openingBalanceCashValue` from `opening`. The server generates its id.

### What each event becomes

| Event | Lines |
|---|---|
| `buy`, `sell` | A linked pair. Cash: `amount`. Instrument: `units`, `cashValue` = minus `amount`, `cashCurrency` = the file's currency. |
| `fee` | A linked pair. Cash: `amount`. Expense: minus `amount`. |
| `dividend`, `interest`, `bonus` | A linked pair. Cash: `amount`. Income: minus `amount`. |
| `deposit`, `withdrawal` | One standalone line on the cash account. |

Every line takes the event's date and description.

The export has trades of a few thousandths of a unit whose amount rounds to
zero. Such a trade becomes one standalone line with units and no `cashValue`:
a `cashValue` of zero would set the holding's portfolio value to nothing.

### Matching

Nothing records the platform's reference, so events are matched to lines the
way statement rows are: dates at most 5 days apart, each line used once, the
most pairs first and then the smallest total date difference.

- A trade matches a line on the instrument account with equal units and equal
  `cashValue`. A line linked to a cash line counts for both.
- Any other cash movement matches a line on the cash account with equal
  amount.

A matched line keeps its description, tags and links, and takes the file's
date. So does the cash line it is linked to, if the amounts agree.

The import never deletes a line, unlinks, changes an amount, or links lines
that already exist, except for transfers between ISAs (see Trading 212). A trade matched to a standalone unit line still needs its
cash movement: it is matched or added on the cash account, left unlinked, and
listed in the preview for linking by hand.

A line in the period, on the cash account or an instrument account, with no
event is flagged and left alone.

### Refused outright

- An account that is neither an `investment-parent` nor an `asset` account, an
  `asset` account given a file with instruments, or an unknown file version or
  kind.
- A file whose events do not lead from `opening` to `closing`.
- A buy or sell whose instrument is not listed, or a sign that does not fit
  the type.
- A period outside the active database's tax year.
- An ISA with a file that is not in GBP.
- A missing fee or income account that the file needs.
- A position before `period.from` that differs from `opening`: cash, or the
  units of any instrument account that already exists, counting its opening
  balance.

A cost differing by more than 0.01 is a warning, not a refusal, since a trade
typed by hand or carried over from another year may round differently.

### Preview

Accounts and symbols to create, events added and matched, lines flagged, cash
and units at each end, warnings and any reason for refusal. Importing the same
file twice shows nothing to add.

No database migration is needed.

### Existing Wealthify accounts

A database that already tracks Wealthify as a single `asset` account can keep
it as the cash account: create the wrapper, set the account's wrapper to it in
the account form, and set its opening balance to the file's opening cash. Any
contributions typed by hand match the file's deposits.

## Trading 212

The second converter. Its history exports give the ISIN, ticker, units, the
price in its own currency and the pounds moved, so it needs no name map:
`trades.json` holds only the version and platform. Each ISA has its own folder
and its own exports.

- `Market`, `Limit` and `Stop` buys and sells are `buy` and `sell`; `Deposit`,
  `Withdrawal`, `Interest on cash` and `Dividend (…)` map to the obvious types.
  Any other action stops the run. No export seen so far contains a sale.
- **Cost is what was paid.** `Total` includes conversion fees and stamp duty,
  so the pound amount is the cost. A price in dollars or euros is kept in
  `exchangeAmount`; a price in pence needs none.
- Exports are merged by `ID`. Dividends have none, so their time, ISIN and
  amount stand in.
- Units have ten decimal places and are exact: the Wealthify rounding rule
  does not apply.
- Dividends are the net amount received. Withholding tax is not recorded.
- An instrument carries its `ticker`, which becomes the ledger symbol.

**A Cash ISA** holds no securities. Its export converts to the same format with
no instruments, and imports into the `asset` account itself, so that interest
is linked to the income account. The statement import would leave it unlinked,
where it counts towards the allowance.

**Transfers between ISAs.** Money moved from one of the holder's ISAs to another
is not a new subscription, but only if the two sides are linked. When the
target is an ISA, a deposit or withdrawal is linked to an unlinked line on
another ISA account with the opposite amount on the same date. This works in
whichever order the two accounts are imported. The preview lists every such
link. It is the one case where the import links a line that already exists.

## Testing

- **Converter.** Made-up exports covering each type, merged overlapping files,
  a renamed fund, the rounding rule both ways, an unmapped name, and clipping
  with the opening position and cost.
- **Against the statements.** On this machine only, the Wealthify converter's
  trades are compared with the quarterly statements, and its holdings with the
  statements' holdings, with each difference explained.
- **Import.** PHPUnit tests covering: a first import that creates accounts, a
  repeat import, a longer file, a hand-typed deposit, a trade typed a few days
  off, a wrong opening position, a stale hash, an ISA wrapper's `isa-income`
  requirement, and a cost basis that matches the file's after import.
- **Private data stays out of git**, and imports are tried on copies of the
  databases.

## Order of work

1. Wealthify converter and `trades.json`.
2. Import in ledger-project.
3. A trial on copies of the real databases, one tax year at a time, oldest
   first.
4. Trading 212 converter, Cash ISA targets and transfer linking.

## Decisions

- **ISIN as ticker** for funds, which have none; the real ticker otherwise.
- **One account per instrument**, as the ledger requires.
- **The converter computes the opening position and cost** from the full
  history.
- **Fee and income accounts are chosen at import**, not stored.
- **Matching by amounts and date**, with no stored reference and so no
  migration.
