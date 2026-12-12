<?php

namespace App\Service;

use App\Entity\Account;
use App\Entity\Currency;
use App\Entity\Line;
use App\Money\Decimal;
use Doctrine\ORM\EntityManagerInterface;

/**
 * Reconciles one extracted bank statement (the JSON written by the
 * statement extractor) with one account's lines. See
 * docs/superpowers/specs/2026-12-12-statement-extractor-and-import-design.md.
 *
 * An import only ever adds standalone lines, or changes a matched line's
 * date, `order` or (when it has none) exchange tag. It never deletes, links,
 * unlinks, or touches an amount, description or tag.
 */
class StatementImportService
{
    public const WINDOW_DAYS = 5;

    /** Bounds the search for which earlier-dated lines belong to the statement. */
    private const SEARCH_LIMIT = 100000;

    public function __construct(
        private readonly EntityManagerInterface $em,
        private readonly LedgerStateService $state,
    ) {
    }

    /**
     * What an import would do, without doing it.
     *
     * @param array<string, mixed> $file
     *
     * @return array<string, mixed> the plan, including its own `hash`
     */
    public function preview(Account $account, array $file): array
    {
        return $this->plan($account, $this->parse($account, $file));
    }

    /**
     * @param array<string, mixed> $file
     *
     * @throws StalePlanException if the account changed since the preview
     */
    public function apply(Account $account, array $file, string $hash): void
    {
        $this->em->wrapInTransaction(function () use ($account, $file, $hash) {
            $statement = $this->parse($account, $file);
            $plan = $this->plan($account, $statement);
            if (!hash_equals($plan['hash'], $hash)) {
                throw new StalePlanException('The account changed since the preview — preview the file again.');
            }
            if ($plan['problems']) {
                throw new \InvalidArgumentException($plan['problems'][0]);
            }

            $lines = $this->em->getRepository(Line::class);
            $byRow = [];
            foreach ($plan['matched'] as $match) {
                $line = $lines->find($match['lineId']);
                $line->setDate($match['date']);
                if ($match['addsExchange']) {
                    $row = $statement['rows'][$match['row']];
                    $line->setExchangeAmount($row['exchangeAmount']);
                    $line->setExchangeCurrency($this->currency($row['exchangeCurrency']));
                }
                $byRow[$match['row']] = $line;
            }
            foreach ($plan['added'] as $added) {
                $row = $statement['rows'][$added['row']];
                $line = (new Line())
                    ->setAccount($account)
                    ->setAmount($row['amount'])
                    ->setDate($row['date'])
                    ->setDescription($row['description']);
                if (isset($row['exchangeAmount'])) {
                    $line->setExchangeAmount($row['exchangeAmount']);
                    $line->setExchangeCurrency($this->currency($row['exchangeCurrency']));
                }
                $this->em->persist($line);
                $byRow[$added['row']] = $line;
            }

            // On each date of the statement: its rows first, in statement
            // order, then the lines it doesn't have, keeping their order.
            ksort($byRow);
            $days = [];
            foreach ($byRow as $line) {
                $days[$line->getDate()][] = $line;
            }
            foreach ($plan['flagged'] as $flagged) {
                if (isset($days[$flagged['date']])) {
                    $days[$flagged['date']][] = $lines->find($flagged['lineId']);
                }
            }
            foreach ($days as $day) {
                if (\count($day) < 2) {
                    continue;
                }
                foreach ($day as $order => $line) {
                    if (($line->getLineOrder() ?? 0) !== $order) {
                        $line->setLineOrder($order);
                    }
                }
            }
        });
    }

    /** @return array{period: array{from: string, to: string}, openingBalance: string, closingBalance: string, rows: list<array<string, string>>} */
    private function parse(Account $account, array $file): array
    {
        if (!\in_array($account->getType(), ['asset', 'liability'], true)) {
            throw new \InvalidArgumentException('Statements can only be imported into asset and liability accounts.');
        }
        if (1 !== ($file['version'] ?? null) || !\is_array($file['rows'] ?? null)) {
            throw new \InvalidArgumentException('This is not a statement extractor file (version 1).');
        }
        if (($file['accountType'] ?? null) !== $account->getType()) {
            throw new \InvalidArgumentException(sprintf('The statement is for an %s account, this is an %s account.', (string) ($file['accountType'] ?? 'unknown'), $account->getType()));
        }
        $currency = $account->getCurrency()?->getCode();
        if (($file['currency'] ?? null) !== $currency) {
            throw new \InvalidArgumentException(sprintf('The statement is in %s, this account is in %s.', (string) ($file['currency'] ?? 'no currency'), $currency ?? 'no currency'));
        }

        $from = $this->date($file['period']['from'] ?? null);
        $to = $this->date($file['period']['to'] ?? null);
        $opening = $this->amount($file['openingBalance'] ?? null);
        $closing = $this->amount($file['closingBalance'] ?? null);

        $rows = [];
        foreach ($file['rows'] as $raw) {
            if (!\is_array($raw)) {
                throw new \InvalidArgumentException('A row is not an object.');
            }
            $row = [
                'date' => $this->date($raw['date'] ?? null),
                'amount' => $this->amount($raw['amount'] ?? null),
                'description' => \is_string($raw['description'] ?? null) ? trim($raw['description']) : '',
            ];
            if ($row['date'] < $from || $row['date'] > $to) {
                throw new \InvalidArgumentException(sprintf('A row dated %s is outside the statement period.', $row['date']));
            }
            if (isset($raw['exchangeAmount']) || isset($raw['exchangeCurrency'])) {
                $row['exchangeAmount'] = $this->amount($raw['exchangeAmount'] ?? null);
                $row['exchangeCurrency'] = $this->currency($raw['exchangeCurrency'] ?? null)->getCode();
            }
            $rows[] = $row;
        }

        if (Decimal::add($opening, Decimal::sum(array_column($rows, 'amount'))) !== $closing) {
            throw new \InvalidArgumentException('The file is inconsistent: its rows do not lead from the opening to the closing balance.');
        }
        $this->state->assertDatesInActiveTaxYear([$from, $to]);

        return ['period' => ['from' => $from, 'to' => $to], 'openingBalance' => $opening, 'closingBalance' => $closing, 'rows' => $rows];
    }

    /** @return array<string, mixed> */
    private function plan(Account $account, array $statement): array
    {
        ['from' => $from, 'to' => $to] = $statement['period'];
        $rows = $statement['rows'];

        $lines = $this->em->getRepository(Line::class)->findBy(['account' => $account]);
        usort($lines, static fn (Line $a, Line $b) => [$a->getDate(), $a->getLineOrder() ?? 0, $a->getId()] <=> [$b->getDate(), $b->getLineOrder() ?? 0, $b->getId()]);

        $inPeriod = array_values(array_filter($lines, static fn (Line $l) => $l->getDate() >= $from && $l->getDate() <= $to));
        $before = array_values(array_filter($lines, fn (Line $l) => $l->getDate() < $from && $this->daysBetween($l->getDate(), $from) <= self::WINDOW_DAYS));
        $after = array_values(array_filter($lines, fn (Line $l) => $l->getDate() > $to && $this->daysBetween($to, $l->getDate()) <= self::WINDOW_DAYS));

        /** @var array<int, Line> $matches row index => line */
        $matches = $this->match($rows, $inPeriod);

        $sumBefore = Decimal::add($account->getOpeningBalance() ?? '0', Decimal::sum(array_map(
            static fn (Line $l) => $l->getAmount(),
            array_filter($lines, static fn (Line $l) => $l->getDate() < $from),
        )));

        // A line dated just before the period belongs to it only if the
        // balance says so: otherwise last month's identical payment, already
        // imported, would be taken for this month's.
        $excess = Decimal::sub($sumBefore, $statement['openingBalance']);
        if ('0' !== $excess) {
            $matches += $this->matchEarlier($rows, $before, $matches, $excess);
        }
        $matches += $this->match(array_diff_key($rows, $matches), $after);
        ksort($matches);

        $matchedIds = [];
        $matched = [];
        foreach ($matches as $i => $line) {
            $matchedIds[$line->getId()] = true;
            $matched[] = [
                'row' => $i,
                'lineId' => $line->getId(),
                'date' => $rows[$i]['date'],
                'previousDate' => $line->getDate(),
                'amount' => $line->getAmount(),
                'description' => $line->getDescription(),
                'statementDescription' => $rows[$i]['description'],
                'addsExchange' => isset($rows[$i]['exchangeAmount']) && null === $line->getExchangeAmount(),
            ];
        }

        $added = [];
        foreach (array_diff_key($rows, $matches) as $i => $row) {
            $added[] = ['row' => $i] + $row;
        }

        $flagged = [];
        foreach ($inPeriod as $line) {
            if (!isset($matchedIds[$line->getId()])) {
                $flagged[] = ['lineId' => $line->getId(), 'date' => $line->getDate(), 'amount' => $line->getAmount(), 'description' => $line->getDescription()];
            }
        }

        $ledgerOpening = $sumBefore;
        foreach ($matches as $line) {
            if ($line->getDate() < $from) {
                $ledgerOpening = Decimal::sub($ledgerOpening, $line->getAmount());
            }
        }
        $flaggedTotal = Decimal::sum(array_column($flagged, 'amount'));

        $problems = [];
        if ($ledgerOpening !== $statement['openingBalance']) {
            $problems[] = sprintf(
                'The account holds %s before %s, the statement says %s (difference %s).',
                $ledgerOpening, $from, $statement['openingBalance'], Decimal::sub($ledgerOpening, $statement['openingBalance']),
            );
        }

        $plan = [
            'period' => $statement['period'],
            'added' => $added,
            'matched' => $matched,
            'flagged' => $flagged,
            'flaggedTotal' => $flaggedTotal,
            'openingBalance' => $statement['openingBalance'],
            'ledgerOpeningBalance' => $ledgerOpening,
            'closingBalance' => $statement['closingBalance'],
            'ledgerClosingBalance' => Decimal::sum([$ledgerOpening, Decimal::sum(array_column($rows, 'amount')), $flaggedTotal]),
            'problems' => $problems,
        ];
        $plan['hash'] = hash('sha256', json_encode([$account->getId(), $plan], \JSON_THROW_ON_ERROR));

        return $plan;
    }

    /**
     * Pair rows with lines of the same amount dated within the window: as
     * many pairs as possible, then the smallest total date difference,
     * never crossing in date order.
     *
     * @param array<int, array<string, string>> $rows  keyed by row index
     * @param list<Line>                        $lines in date order
     *
     * @return array<int, Line>
     */
    private function match(array $rows, array $lines): array
    {
        $rowsByAmount = [];
        foreach ($rows as $i => $row) {
            $rowsByAmount[$row['amount']][$i] = $row['date'];
        }
        $linesByAmount = [];
        foreach ($lines as $line) {
            $linesByAmount[$line->getAmount()][] = $line;
        }

        $matches = [];
        foreach ($rowsByAmount as $amount => $dates) {
            $candidates = $linesByAmount[$amount] ?? [];
            if (!$candidates) {
                continue;
            }
            asort($dates);
            $indexes = array_keys($dates);
            $n = \count($indexes);
            $m = \count($candidates);

            // best[i][j] = [pairs, -total days] for rows i.. and lines j..
            $best = array_fill(0, $n + 1, array_fill(0, $m + 1, [0, 0]));
            $take = [];
            for ($i = $n - 1; $i >= 0; --$i) {
                for ($j = $m - 1; $j >= 0; --$j) {
                    $best[$i][$j] = max($best[$i + 1][$j], $best[$i][$j + 1]);
                    $days = $this->daysBetween($dates[$indexes[$i]], $candidates[$j]->getDate());
                    if ($days <= self::WINDOW_DAYS) {
                        $paired = [$best[$i + 1][$j + 1][0] + 1, $best[$i + 1][$j + 1][1] - $days];
                        if ($paired >= $best[$i][$j]) {
                            $best[$i][$j] = $paired;
                            $take[$i][$j] = true;
                        }
                    }
                }
            }
            for ($i = 0, $j = 0; $i < $n && $j < $m;) {
                if (isset($take[$i][$j])) {
                    $matches[$indexes[$i++]] = $candidates[$j++];
                } elseif ($best[$i][$j] === $best[$i + 1][$j]) {
                    ++$i;
                } else {
                    ++$j;
                }
            }
        }

        return $matches;
    }

    /**
     * The fewest lines dated before the period, latest first, that pair with
     * unmatched rows and add up to exactly the excess — or none.
     *
     * @param list<Line>       $before  in date order
     * @param array<int, Line> $matches
     *
     * @return array<int, Line>
     */
    private function matchEarlier(array $rows, array $before, array $matches, string $excess): array
    {
        $open = array_diff_key($rows, $matches);
        $before = array_reverse($before);
        $steps = 0;

        $search = function (int $start, int $wanted, string $remaining, array $open, array $chosen) use (&$search, &$steps, $before): ?array {
            if (0 === $wanted) {
                return '0' === $remaining ? $chosen : null;
            }
            for ($k = $start; $k <= \count($before) - $wanted && $steps < self::SEARCH_LIMIT; ++$k) {
                ++$steps;
                $line = $before[$k];
                foreach ($open as $i => $row) {
                    if ($row['amount'] === $line->getAmount() && $this->daysBetween($line->getDate(), $row['date']) <= self::WINDOW_DAYS) {
                        $found = $search($k + 1, $wanted - 1, Decimal::sub($remaining, $line->getAmount()), array_diff_key($open, [$i => true]), $chosen + [$i => $line]);
                        if (null !== $found) {
                            return $found;
                        }
                        break; // the earliest open row is as good as any later one
                    }
                }
            }

            return null;
        };

        for ($size = 1; $size <= \count($before); ++$size) {
            $found = $search(0, $size, $excess, $open, []);
            if (null !== $found) {
                return $found;
            }
        }

        return [];
    }

    private function daysBetween(string $a, string $b): int
    {
        return (int) abs((new \DateTimeImmutable($a))->diff(new \DateTimeImmutable($b))->days);
    }

    private function date(mixed $value): string
    {
        $date = \is_string($value) ? \DateTimeImmutable::createFromFormat('!Y-m-d', $value) : false;
        if (false === $date || $date->format('Y-m-d') !== $value) {
            throw new \InvalidArgumentException('The file has a missing or malformed date.');
        }

        return $value;
    }

    private function amount(mixed $value): string
    {
        $amount = \is_string($value) ? Decimal::parse($value) : null;
        if (null === $amount) {
            throw new \InvalidArgumentException('Every amount in the file must be a decimal string.');
        }

        return $amount;
    }

    private function currency(mixed $code): Currency
    {
        $currency = \is_string($code) ? $this->em->getRepository(Currency::class)->find($code) : null;
        if (null === $currency) {
            throw new \InvalidArgumentException(sprintf('Unknown currency code "%s".', \is_string($code) ? $code : ''));
        }

        return $currency;
    }
}
