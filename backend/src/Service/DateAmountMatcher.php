<?php

namespace App\Service;

use App\Money\Decimal;

/**
 * Pairs what a file says happened with lines already in the ledger, for the
 * statement and trade imports. An item and a candidate can pair only if their
 * keys are equal (an amount, or units with cash) and their dates are at most
 * WINDOW_DAYS apart; descriptions are never compared.
 *
 * Items are `key, date`; candidates are `key, date, value, line`, in ledger
 * order, `value` being what the line adds to its account's balance.
 */
class DateAmountMatcher
{
    public const WINDOW_DAYS = 5;

    /** Bounds the search for which earlier-dated lines belong to the file. */
    private const SEARCH_LIMIT = 100000;

    /**
     * Lines dated in the period are paired first. A line dated just before it
     * belongs to it only if the balance says so — `$excess` is how much the
     * balance before the period exceeds the file's opening one — or last
     * month's identical payment, already imported, would be taken for this
     * month's. Lines just after it take whatever items are left.
     *
     * @template C of array{key: string, date: string, value: string}
     *
     * @param array<int, array{key: string, date: string}> $items
     * @param list<C>                                     $candidates
     *
     * @return array<int, C> item index => candidate
     */
    public static function reconcile(array $items, array $candidates, string $from, string $to, string $excess): array
    {
        $inPeriod = array_values(array_filter($candidates, static fn ($c) => $c['date'] >= $from && $c['date'] <= $to));
        $before = array_values(array_filter($candidates, static fn ($c) => $c['date'] < $from && self::daysBetween($c['date'], $from) <= self::WINDOW_DAYS));
        $after = array_values(array_filter($candidates, static fn ($c) => $c['date'] > $to && self::daysBetween($to, $c['date']) <= self::WINDOW_DAYS));

        $matches = self::pair($items, $inPeriod);
        if ('0' !== $excess) {
            $matches += self::earlier($items, $before, $matches, $excess);
        }
        $matches += self::pair(array_diff_key($items, $matches), $after);
        ksort($matches);

        return $matches;
    }

    /**
     * As many pairs as possible, then the smallest total date difference,
     * never crossing in date order.
     */
    private static function pair(array $items, array $candidates): array
    {
        $itemsByKey = [];
        foreach ($items as $i => $item) {
            $itemsByKey[$item['key']][$i] = $item['date'];
        }
        $candidatesByKey = [];
        foreach ($candidates as $candidate) {
            $candidatesByKey[$candidate['key']][] = $candidate;
        }

        $matches = [];
        foreach ($itemsByKey as $key => $dates) {
            $same = $candidatesByKey[$key] ?? [];
            if (!$same) {
                continue;
            }
            asort($dates);
            $indexes = array_keys($dates);
            $n = \count($indexes);
            $m = \count($same);

            // best[i][j] = [pairs, -total days] for items i.. and candidates j..
            $best = array_fill(0, $n + 1, array_fill(0, $m + 1, [0, 0]));
            $take = [];
            for ($i = $n - 1; $i >= 0; --$i) {
                for ($j = $m - 1; $j >= 0; --$j) {
                    $best[$i][$j] = max($best[$i + 1][$j], $best[$i][$j + 1]);
                    $days = self::daysBetween($dates[$indexes[$i]], $same[$j]['date']);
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
                    $matches[$indexes[$i++]] = $same[$j++];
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
     * The fewest candidates dated before the period, latest first, that pair
     * with unmatched items and add up to exactly the excess — or none.
     */
    private static function earlier(array $items, array $before, array $matches, string $excess): array
    {
        $open = array_diff_key($items, $matches);
        $before = array_reverse($before);
        $steps = 0;

        $search = function (int $start, int $wanted, string $remaining, array $open, array $chosen) use (&$search, &$steps, $before): ?array {
            if (0 === $wanted) {
                return '0' === $remaining ? $chosen : null;
            }
            for ($k = $start; $k <= \count($before) - $wanted && $steps < self::SEARCH_LIMIT; ++$k) {
                ++$steps;
                $candidate = $before[$k];
                foreach ($open as $i => $item) {
                    if ($item['key'] === $candidate['key'] && self::daysBetween($candidate['date'], $item['date']) <= self::WINDOW_DAYS) {
                        $found = $search($k + 1, $wanted - 1, Decimal::sub($remaining, $candidate['value']), array_diff_key($open, [$i => true]), $chosen + [$i => $candidate]);
                        if (null !== $found) {
                            return $found;
                        }
                        break; // the earliest open item is as good as any later one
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

    public static function daysBetween(string $a, string $b): int
    {
        return (int) abs((new \DateTimeImmutable($a))->diff(new \DateTimeImmutable($b))->days);
    }
}
