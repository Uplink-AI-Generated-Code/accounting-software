<?php

namespace App\Service;

use App\Entity\Account;
use App\Entity\Line;
use App\Money\Decimal;
use Doctrine\ORM\EntityManagerInterface;

/**
 * Ported from lib/matching.js's getComparableAmount / getDirectComparableAmount
 * — see that file's comments for why two variants exist (the mirrored vs.
 * natural sign convention). This is the one piece of business logic that
 * used to require the whole ledger loaded client-side (searching every
 * unmatched entry for a plausible counterpart); now it's a query.
 *
 * A candidate is, by definition, a standalone line (`transaction IS
 * NULL`) — a line already inside a linked Transaction is never offered,
 * since it's already matched. There's no `excludeTransactionId` parameter
 * here: the current draft's own account is always in `excludeAccountIds`
 * already, which is what would have kept a standalone line from matching
 * itself anyway — a transaction id to additionally exclude has no
 * candidates to speak of under this model.
 */
class MatchingService
{
    /** How far apart two dates may be for a match, unless asked otherwise. */
    public const DEFAULT_DAYS = 3;

    public function __construct(
        private readonly EntityManagerInterface $em,
        private readonly LedgerStateService $ledgerState,
    ) {
    }

    /**
     * $targetAmount is a canonical decimal string (see App\Money\Decimal);
     * comparing canonical strings with `!==` is exact equality.
     *
     * @param string[] $excludeAccountIds
     *
     * @return array<int, array{lineId: int, line: array<string, mixed>, account: array<string, mixed>}>
     */
    public function findCandidates(
        string $targetCurrency,
        string $targetAmount,
        string $date,
        array $excludeAccountIds,
        string $mode,
    ): array {
        return $this->candidatesAmong(
            $this->standaloneLines($excludeAccountIds),
            $targetCurrency,
            $targetAmount,
            $date,
            'direct' === $mode,
        );
    }

    /**
     * The same search a ledger row runs when it's opened, for every
     * unmatched line of one account at once. Lines with no candidate are
     * left out.
     *
     * @return array<int, array{line: array<string, mixed>, candidates: array<int, array<string, mixed>>}>
     */
    public function findBulkCandidates(Account $account, int $maxDays = self::DEFAULT_DAYS): array
    {
        $own = $this->em->getRepository(Line::class)->findBy(
            ['account' => $account, 'transaction' => null],
            ['date' => 'ASC', 'lineOrder' => 'ASC', 'id' => 'ASC'],
        );
        $others = $this->standaloneLines([$account->getId()]);

        $result = [];
        foreach ($own as $line) {
            // As the row editor does (AccountLedger's matchParams): nothing
            // for a zero amount, and an exchange tag, if set, is what's
            // searched for.
            if ('0' === $line->getAmount()) {
                continue;
            }
            $currency = $account->getCurrency()?->getCode();
            $amount = $line->getAmount();
            $exchange = $line->getExchangeAmount();
            if (null !== $exchange && '0' !== $exchange && null !== $line->getExchangeCurrency()) {
                $currency = $line->getExchangeCurrency()->getCode();
                $amount = $exchange;
            }
            if (null === $currency) {
                continue;
            }

            $candidates = $this->candidatesAmong($others, $currency, Decimal::neg($amount), $line->getDate(), false, $maxDays);
            if ($candidates) {
                $result[] = ['line' => $this->ledgerState->lineToArray($line), 'candidates' => $candidates];
            }
        }

        return $result;
    }

    /**
     * @param string[] $excludeAccountIds
     *
     * @return Line[]
     */
    private function standaloneLines(array $excludeAccountIds): array
    {
        $qb = $this->em->createQueryBuilder();
        $qb->select('l')
            ->from(Line::class, 'l')
            ->where('l.transaction IS NULL');

        if ($excludeAccountIds) {
            $qb->andWhere($qb->expr()->notIn('IDENTITY(l.account)', ':excludeAccounts'))->setParameter('excludeAccounts', $excludeAccountIds);
        }

        return $qb->getQuery()->getResult();
    }

    /**
     * @param Line[] $lines
     *
     * @return array<int, array{lineId: int, line: array<string, mixed>, account: array<string, mixed>}>
     */
    private function candidatesAmong(array $lines, string $targetCurrency, string $targetAmount, string $date, bool $direct, int $maxDays = self::DEFAULT_DAYS): array
    {
        $candidates = [];
        foreach ($lines as $line) {
            $acc = $line->getAccount();
            $comparable = $this->comparableAmount($line, $acc, $targetCurrency, $direct);
            if (null === $comparable || $comparable !== $targetAmount) {
                continue;
            }
            $days = $this->daysDiff($date, $line->getDate());
            if (abs($days) > $maxDays) {
                continue;
            }
            $candidates[] = ['days' => abs($days), 'line' => $line, 'account' => $acc];
        }

        usort($candidates, static fn ($a, $b) => $a['days'] <=> $b['days']);

        return array_map(fn ($c) => [
            'lineId' => $c['line']->getId(),
            'line' => $this->ledgerState->lineToArray($c['line']),
            'account' => $this->ledgerState->accountToArray($c['account']),
        ], $candidates);
    }

    // Mirrors getComparableAmount (direct=false) / getDirectComparableAmount
    // (direct=true) exactly — see lib/matching.js.
    private function comparableAmount(Line $line, Account $acc, string $targetCurrency, bool $direct): ?string
    {
        if ('investment' === $acc->getType()) {
            if ($line->getCashCurrency()?->getCode() !== $targetCurrency || null === $line->getCashValue()) {
                return null;
            }

            return $direct ? Decimal::neg($line->getCashValue()) : $line->getCashValue();
        }
        if ($acc->getCurrency()?->getCode() === $targetCurrency) {
            return $line->getAmount();
        }
        if (!$direct && $line->getExchangeCurrency()?->getCode() === $targetCurrency) {
            return $line->getExchangeAmount();
        }

        return null;
    }

    private function daysDiff(string $a, string $b): int
    {
        $ta = new \DateTimeImmutable($a);
        $tb = new \DateTimeImmutable($b);

        return (int) round(($tb->getTimestamp() - $ta->getTimestamp()) / 86400);
    }
}
