<?php

namespace App\Service;

use App\Entity\Account;
use App\Entity\Line;
use App\Entity\Transaction;
use App\Money\Decimal;
use BcMath\Number;
use Doctrine\ORM\EntityManagerInterface;

/**
 * Ported from src/lib/isa.js's computeIsaUsage/isaProducts/isExternalLine/
 * priorPoolEntering — kept as close as possible to that source (same
 * variable names, same order of operations) to make auditing the two side
 * by side easy. See CLAUDE.md's "ISA allowance engine" section for why
 * the flexible-ISA lot-tracking has to be simulated chronologically
 * rather than computed as a running deposits-minus-withdrawals total —
 * that mistake produced wrong (negative) numbers before.
 *
 * isaRulesFor()/ISA_RULE_TABLE (the annual caps) and taxYearStartYearFor()/
 * taxYearBounds() stay client-side — they're pure, static rules over data
 * the frontend already has (today's date, the account list), not
 * something that needs a database. Only the actual usage computation,
 * which needs every ISA-tagged account's full transaction history,
 * lives here.
 */
class IsaAllowanceService
{
    private const ISA_KINDS = ['cash-isa', 'stocks-shares-isa', 'lifetime-isa', 'innovative-finance-isa'];

    public function __construct(
        private readonly EntityManagerInterface $em,
        private readonly LedgerStateService $ledgerState,
    ) {
    }

    /** @return array{byKind: array<string, string>, total: string} */
    public function computeUsage(int $startYear): array
    {
        $start = sprintf('%d-04-06', $startYear);
        $end = sprintf('%d-04-05', $startYear + 1);

        $byKind = array_fill_keys(self::ISA_KINDS, new Number(0));

        $accounts = array_map($this->ledgerState->accountToArray(...), $this->em->getRepository(Account::class)->findAll());
        $products = $this->isaProducts($accounts);

        $isaAccountIds = [];
        foreach ($products as $p) {
            foreach ($p['accountIds'] as $id) {
                $isaAccountIds[$id] = true;
            }
        }
        $isaAccountIds = array_keys($isaAccountIds);
        if (!$isaAccountIds) {
            $byKindOut = array_map(static fn (Number $n) => Decimal::canonical((string) $n), $byKind);

            return ['byKind' => $byKindOut, 'total' => Decimal::sum($byKindOut)];
        }

        $transactions = $this->transactionsTouching($isaAccountIds);

        // Non-flexible: every deposit counts, withdrawals never reduce
        // anything.
        foreach (array_filter($products, static fn ($p) => !$p['flexible']) as $product) {
            $deposits = new Number(0);
            foreach ($transactions as $t) {
                foreach ($t['lines'] as $line) {
                    if (!\in_array($line['accountId'], $product['accountIds'], true)) {
                        continue;
                    }
                    $amount = $this->contributionAmount($line, $accounts);
                    if (null === $amount || $amount <= 0) {
                        continue;
                    }
                    if ($line['date'] < $start || $line['date'] > $end) {
                        continue;
                    }
                    if ($this->isExternalLine($t, $line, $accounts)) {
                        $deposits += $amount;
                    }
                }
            }
            $byKind[$product['kind']] = ($byKind[$product['kind']] ?? new Number(0)) + $deposits;
        }

        // Flexible: simulate withdrawal/replacement ordering together, in
        // date order across all of them, since a this-year withdrawal
        // from one can be replaced into another.
        $flexProducts = array_values(array_filter($products, static fn ($p) => $p['flexible']));
        if ($flexProducts) {
            $state = [];
            $accountToProduct = [];
            foreach ($flexProducts as $p) {
                $state[$p['accountId']] = [
                    'product' => $p,
                    'priorBalance' => $this->priorPoolEntering($p, $accounts, $transactions, $start),
                    'priorReplaceable' => new Number(0),
                    'thisYearBalance' => new Number(0),
                ];
                foreach ($p['accountIds'] as $id) {
                    $accountToProduct[$id] = $p;
                }
            }
            $globalReplaceable = new Number(0); // this-year money, replaceable into any flexible ISA

            $events = [];
            foreach ($transactions as $t) {
                // The sending side of a transfer first, so the receiving side
                // knows how much of it was this year's money.
                $lines = $t['lines'];
                usort($lines, fn ($a, $b) => ($this->contributionAmount($a, $accounts) ?? new Number(0)) <=> ($this->contributionAmount($b, $accounts) ?? new Number(0)));
                foreach ($lines as $line) {
                    $product = $accountToProduct[$line['accountId']] ?? null;
                    if (!$product) {
                        continue;
                    }
                    $amount = $this->contributionAmount($line, $accounts);
                    if (null === $amount || 0 === $amount->compare(0)) {
                        continue;
                    }
                    if ($line['date'] < $start || $line['date'] > $end) {
                        continue;
                    }
                    if ($this->isExternalLine($t, $line, $accounts)) {
                        $events[] = ['date' => $line['date'], 'type' => 'external', 'amount' => $amount, 'product' => $product];
                    } elseif ($this->isIsaTransferLine($t, $line, $accounts, $product['accountIds'])) {
                        // A transfer of already-subscribed capital between
                        // two of the user's own ISA products — not a new
                        // subscription (isExternalLine() already says so),
                        // but the money still needs to be tracked into the
                        // receiving product, or a later withdrawal-and-
                        // replacement of this same money would wrongly look
                        // like a fresh subscription (it did once, for real
                        // data — see CLAUDE.md's ISA allowance engine notes).
                        $events[] = ['date' => $line['date'], 'type' => 'transfer', 'amount' => $amount, 'product' => $product, 'transactionId' => $t['transactionId']];
                    }
                }
            }
            usort($events, static fn ($a, $b) => $a['date'] <=> $b['date']);

            $carried = []; // transaction id => this-year money on its way between ISAs
            foreach ($events as $ev) {
                $key = $ev['product']['accountId'];
                $s = $state[$key];
                if ('transfer' === $ev['type']) {
                    if ($ev['amount'] < 0) {
                        // Money leaving this flexible product for another
                        // of the user's own ISAs — draw down whatever's
                        // tracked here so it doesn't linger as phantom
                        // replaceable capacity in this product.
                        $w = -$ev['amount'];
                        $fromThisYear = min($w, $s['thisYearBalance']);
                        $s['thisYearBalance'] -= $fromThisYear;
                        $carried[$ev['transactionId']] = $fromThisYear;
                        $w -= $fromThisYear;
                        $fromPrior = min($w, $s['priorBalance']);
                        $s['priorBalance'] -= $fromPrior;
                    } else {
                        // Money arriving from another of the user's own
                        // ISAs: what left there as this year's stays this
                        // year's. The rest is older money, replaceable only
                        // back into this account. From a non-flexible ISA
                        // nothing is tracked, so it all counts as older.
                        $thisYear = min($ev['amount'], $carried[$ev['transactionId']] ?? new Number(0));
                        $s['thisYearBalance'] += $thisYear;
                        $s['priorBalance'] += $ev['amount'] - $thisYear;
                    }
                } elseif ($ev['amount'] < 0) {
                    // Withdrawal: this year's own money goes first, freeing
                    // capacity usable anywhere; anything beyond that draws
                    // on older money, freeing capacity usable only back
                    // into this same ISA.
                    $w = -$ev['amount'];
                    $fromThisYear = min($w, $s['thisYearBalance']);
                    $s['thisYearBalance'] -= $fromThisYear;
                    $globalReplaceable += $fromThisYear;
                    $w -= $fromThisYear;
                    $fromPrior = min($w, $s['priorBalance']);
                    $s['priorBalance'] -= $fromPrior;
                    $s['priorReplaceable'] += $fromPrior;
                } else {
                    // Deposit: first pays down this ISA's own
                    // same-account-only replacement obligation, then any
                    // outstanding this-year capacity from anywhere, and
                    // only what's left over is a genuinely new
                    // subscription.
                    $d = $ev['amount'];
                    $fillPrior = min($d, $s['priorReplaceable']);
                    $s['priorReplaceable'] -= $fillPrior;
                    $s['priorBalance'] += $fillPrior;
                    $d -= $fillPrior;
                    $fillGlobal = min($d, $globalReplaceable);
                    $globalReplaceable -= $fillGlobal;
                    $s['thisYearBalance'] += $fillGlobal;
                    $d -= $fillGlobal;
                    $s['thisYearBalance'] += $d;
                }
                $state[$key] = $s;
            }

            // A product's displayed usage is simply how much
            // this-year-sourced money is currently sitting in it — see
            // isa.js's computeIsaUsage for the full reasoning.
            foreach ($state as $s) {
                $byKind[$s['product']['kind']] = ($byKind[$s['product']['kind']] ?? new Number(0)) + max(new Number(0), $s['thisYearBalance']);
            }
        }

        $byKindOut = array_map(static fn (Number $n) => Decimal::canonical((string) $n), $byKind);

        return ['byKind' => $byKindOut, 'total' => Decimal::sum($byKindOut)];
    }

    /** @param array<int, array<string, mixed>> $accounts */
    private function isaProducts(array $accounts): array
    {
        $products = [];
        foreach ($accounts as $a) {
            if ('investment-parent' === $a['type'] && 'stocks-shares-isa' === ($a['isaKind'] ?? null)) {
                $childIds = array_values(array_map(
                    static fn ($x) => $x['id'],
                    array_filter($accounts, static fn ($x) => ($x['parentId'] ?? null) === $a['id'])
                ));
                $products[] = [
                    'accountId' => $a['id'],
                    'kind' => 'stocks-shares-isa',
                    'flexible' => !empty($a['flexible']),
                    'accountIds' => $childIds,
                ];
            } elseif (!empty($a['isaKind']) && 'stocks-shares-isa' !== $a['isaKind']) {
                $products[] = [
                    'accountId' => $a['id'],
                    'kind' => $a['isaKind'],
                    'flexible' => !empty($a['flexible']),
                    'accountIds' => [$a['id']],
                ];
            }
        }

        return $products;
    }

    /**
     * A line's other leg counts as "internal to the ISA" — and so doesn't
     * make this line a new subscription — either because that account is
     * itself ISA-tagged (`isaKind`, a transfer between two of the user's
     * own ISA products) or because it's an `isa-income` account (a
     * dividend/interest credit generated *inside* an ISA, which HMRC
     * doesn't count against the subscription limit even though the money
     * is genuinely new — see CLAUDE.md's "ISA allowance engine"). Unlike
     * `isaKind` accounts, `isa-income` accounts aren't themselves one of
     * the `isaProducts()` — they never accrue usage of their own, they
     * only ever appear here as a counterpart.
     *
     * @param array<string, mixed>            $t
     * @param array<string, mixed>            $line
     * @param array<int, array<string, mixed>> $accounts
     */
    private function isExternalLine(array $t, array $line, array $accounts): bool
    {
        $others = array_filter($t['lines'], static fn ($l) => $l['accountId'] !== $line['accountId']);
        if (!$others) {
            return true;
        }

        return !array_any($others, function ($l) use ($accounts) {
            $oAcc = $this->findAccount($accounts, $l['accountId']);

            return $oAcc && (!empty($oAcc['isaKind']) || 'isa-income' === $oAcc['type']);
        });
    }

    /**
     * True when this line's other leg sits on a real ISA product account
     * (`isaKind`) — a transfer of already-subscribed capital between two
     * of the user's own ISAs, as opposed to an `isa-income` counterpart
     * (interest/dividends generated inside the ISA, never subscribed
     * money, deliberately left untracked by the flexible pool simulation).
     * Only meaningful for a line `isExternalLine()` has already said is
     * *not* external.
     *
     * A leg on another account of the *same* product doesn't make it one:
     * buying a security inside a Stocks & Shares ISA moves money from its
     * cash subaccount to another, and the money stays this year's.
     *
     * @param array<string, mixed>             $t
     * @param array<string, mixed>             $line
     * @param array<int, array<string, mixed>> $accounts
     * @param string[]                         $sameProduct the accounts of this line's own ISA
     */
    private function isIsaTransferLine(array $t, array $line, array $accounts, array $sameProduct): bool
    {
        $others = array_filter($t['lines'], static fn ($l) => !\in_array($l['accountId'], $sameProduct, true));

        return array_any($others, function ($l) use ($accounts) {
            $oAcc = $this->findAccount($accounts, $l['accountId']);

            return $oAcc && !empty($oAcc['isaKind']);
        });
    }

    /**
     * @param array<string, mixed>             $product
     * @param array<int, array<string, mixed>>  $accounts
     * @param array<int, array<string, mixed>>  $transactions
     */
    private function priorPoolEntering(array $product, array $accounts, array $transactions, string $yearStart): Number
    {
        $pool = new Number(0);
        foreach ($product['accountIds'] as $id) {
            $acc = $this->findAccount($accounts, $id);
            if ($acc) {
                $pool += new Number($acc['openingBalance'] ?? '0');
            }
        }
        foreach ($transactions as $t) {
            foreach ($t['lines'] as $line) {
                if (!\in_array($line['accountId'], $product['accountIds'], true)) {
                    continue;
                }
                $amount = $this->contributionAmount($line, $accounts);
                if (null === $amount || 0 === $amount->compare(0)) {
                    continue;
                }
                if ($line['date'] >= $yearStart) {
                    continue;
                }
                if ($this->isExternalLine($t, $line, $accounts)) {
                    $pool += $amount;
                }
            }
        }

        return max(new Number(0), $pool);
    }

    /**
     * The line's contribution to the ISA pool, as a cash amount (null if
     * it has none). `amount` is a cash figure for every account type except
     * `investment`, where it's a unit count (see CLAUDE.md's "Amounts,
     * currencies, and reference data").
     * For an investment line we use `cashValue` instead — same
     * mirrored-sign convention as `amount` (positive = value entering the
     * account) — and treat an untagged trade (no `cashValue`) as having no
     * verifiable cash contribution rather than guessing.
     *
     * @param array<string, mixed>             $line
     * @param array<int, array<string, mixed>> $accounts
     */
    private function contributionAmount(array $line, array $accounts): ?Number
    {
        $acc = $this->findAccount($accounts, $line['accountId']);
        $raw = $acc && 'investment' === $acc['type'] ? ($line['cashValue'] ?? null) : $line['amount'];

        return null === $raw ? null : new Number($raw);
    }

    /** @param array<int, array<string, mixed>> $accounts */
    private function findAccount(array $accounts, string $id): ?array
    {
        return array_find($accounts, static fn ($a) => $a['id'] === $id);
    }

    /**
     * Every record (linked transaction or standalone line) touching any
     * of these accounts, in the same `{transactionId, lines}` shape
     * readState()/accountLedger() use. A standalone line has no siblings
     * to check in isExternalLine(), so it's trivially always external —
     * but it still has to actually appear here, or a withdrawal-turned-
     * standalone-deposit would silently vanish from the simulation.
     *
     * @param string[] $accountIds
     *
     * @return array<int, array<string, mixed>>
     */
    private function transactionsTouching(array $accountIds): array
    {
        $placeholders = implode(',', array_fill(0, \count($accountIds), '?'));

        $records = [];

        $transactionIds = $this->em->getConnection()->fetchFirstColumn(
            "SELECT DISTINCT transaction_id FROM line WHERE account_id IN ({$placeholders}) AND transaction_id IS NOT NULL",
            $accountIds
        );
        if ($transactionIds) {
            $transactions = $this->em->getRepository(Transaction::class)->findBy(['id' => $transactionIds]);
            foreach ($transactions as $transaction) {
                $records[] = $this->ledgerState->transactionRecordToArray($transaction);
            }
        }

        $qb = $this->em->createQueryBuilder();
        $standaloneLines = $qb->select('l')
            ->from(Line::class, 'l')
            ->where($qb->expr()->in('IDENTITY(l.account)', ':accountIds'))
            ->andWhere('l.transaction IS NULL')
            ->setParameter('accountIds', $accountIds)
            ->getQuery()->getResult();
        foreach ($standaloneLines as $line) {
            $records[] = $this->ledgerState->standaloneRecordToArray($line);
        }

        return $records;
    }
}
