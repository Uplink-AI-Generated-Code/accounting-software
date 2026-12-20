<?php

namespace App\Service;

use App\Entity\Account;
use App\Entity\Currency;
use App\Entity\Line;
use App\Entity\Symbol;
use App\Entity\Transaction;
use App\Money\Decimal;
use Doctrine\ORM\EntityManagerInterface;

/**
 * Brings a trade file (a platform's cash and holdings history, written by the
 * extractor's `trades` command) into one investment wrapper — a cash
 * subaccount and one investment subaccount per instrument — or, for a file with
 * no instruments, into one cash account. Fee and income accounts are chosen at
 * import. See
 * docs/superpowers/specs/2026-12-12-trade-import-design.md.
 *
 * An import only ever adds accounts and lines, or changes a matched line's date
 * and `order`. It never deletes or unlinks or changes an amount. It links only
 * what it adds, except for money moved between the holder's own ISAs.
 */
class TradeImportService
{
    /** Cost may differ this much from the file's before it is worth a warning. */
    private const COST_TOLERANCE = '0.01';
    private const UNIT_SCALE = 4;

    /** type => [sign of amount, kind of counter account] */
    private const TYPES = [
        'buy' => [-1, null],
        'sell' => [1, null],
        'deposit' => [1, null],
        'withdrawal' => [-1, null],
        'dividend' => [1, 'income'],
        'interest' => [1, 'income'],
        'bonus' => [1, 'bonus'],
        'fee' => [-1, 'fee'],
        // Moves no cash and no units: only the cost of the holding (see parse()).
        'adjustment' => [0, null],
    ];

    /** Cash income the extractor told apart, and adjustments, go to income of their own kind (foreign income is declared apart, and equalisation is capital, not income). */
    private const KINDS = ['fee', 'income', 'bonus', 'dividend', 'interest', 'foreignDividend', 'foreignInterest', 'equalisation'];

    public function __construct(
        private readonly EntityManagerInterface $em,
        private readonly LedgerStateService $state,
    ) {
    }

    /**
     * What an import would do, without doing it.
     *
     * @param array<string, mixed> $file
     * @param Account              $wrapper an investment wrapper, or the cash account itself
     * @param array<string, mixed> $options cashAccountId, feeAccountId, incomeAccountId, bonusAccountId
     *
     * @return array<string, mixed> the plan, including its own `hash`
     */
    public function preview(Account $wrapper, array $file, array $options = []): array
    {
        return $this->plan($wrapper, $this->parse($wrapper, $file), $options)[0];
    }

    /**
     * @param array<string, mixed> $file
     * @param array<string, mixed> $options
     *
     * @throws StalePlanException if the accounts changed since the preview
     */
    public function apply(Account $wrapper, array $file, array $options, string $hash): void
    {
        $this->em->wrapInTransaction(function () use ($wrapper, $file, $options, $hash) {
            $trades = $this->parse($wrapper, $file);
            [$plan, $work] = $this->plan($wrapper, $trades, $options);
            if (!hash_equals($plan['hash'], $hash)) {
                throw new StalePlanException('The accounts changed since the preview — preview the file again.');
            }
            if ($plan['problems']) {
                throw new \InvalidArgumentException($plan['problems'][0]);
            }
            $this->write($wrapper, $trades, $work);
        });
    }

    /** Checks the file on its own terms and returns it normalised. */
    private function parse(Account $wrapper, array $file): array
    {
        if (!\in_array($wrapper->getType(), ['investment-parent', 'asset'], true)) {
            throw new \InvalidArgumentException('Trades can only be imported into an investment wrapper or a cash account.');
        }
        if (1 !== ($file['version'] ?? null) || 'trades' !== ($file['kind'] ?? null) || !\is_array($file['events'] ?? null)) {
            throw new \InvalidArgumentException('This is not a trade file (version 1).');
        }
        $currency = $this->currency($file['currency'] ?? null)->getCode();
        if ($wrapper->getIsaKind() && 'GBP' !== $currency) {
            throw new \InvalidArgumentException('ISA accounts must be denominated in GBP.');
        }
        if ('asset' === $wrapper->getType()) {
            if ($wrapper->getCurrency()?->getCode() !== $currency) {
                throw new \InvalidArgumentException(sprintf('The file is in %s, this account is not.', $currency));
            }
            if ($file['instruments'] ?? []) {
                throw new \InvalidArgumentException('This file holds securities: import it into an investment wrapper.');
            }
        }
        $from = $this->date($file['period']['from'] ?? null);
        $to = $this->date($file['period']['to'] ?? null);

        $instruments = [];
        foreach ($this->entries($file['instruments'] ?? null) as $raw) {
            $id = $this->text($raw['id'] ?? null, 'instrument id', 32);
            if (($raw['currency'] ?? null) !== $currency) {
                throw new \InvalidArgumentException(sprintf('Instrument "%s" is not in %s.', $id, $currency));
            }
            $ticker = strtoupper($this->text($raw['ticker'] ?? $id, 'ticker', 32));
            if (\in_array($ticker, array_column($instruments, 'ticker'), true)) {
                throw new \InvalidArgumentException(sprintf('Two instruments share the ticker "%s".', $ticker));
            }
            $instruments[$id] = ['ticker' => $ticker, 'name' => $this->text($raw['name'] ?? null, 'instrument name', 255)];
        }

        $opening = ['cash' => $this->amount($file['opening']['cash'] ?? null), 'holdings' => []];
        foreach ($this->entries($file['opening']['holdings'] ?? null) as $raw) {
            $opening['holdings'][$this->instrument($raw['instrument'] ?? null, $instruments)] = ['units' => $this->amount($raw['units'] ?? null), 'cost' => $this->amount($raw['cost'] ?? null)];
        }
        $closing = ['cash' => $this->amount($file['closing']['cash'] ?? null), 'holdings' => []];
        foreach ($this->entries($file['closing']['holdings'] ?? null) as $raw) {
            $closing['holdings'][$this->instrument($raw['instrument'] ?? null, $instruments)] = $this->amount($raw['units'] ?? null);
        }

        $events = [];
        $ids = [];
        $cash = $opening['cash'];
        $units = array_map(static fn ($h) => $h['units'], $opening['holdings']);
        foreach ($this->entries($file['events']) as $raw) {
            $id = $this->text($raw['id'] ?? null, 'event id', 100);
            $type = \is_string($raw['type'] ?? null) ? $raw['type'] : '';
            if (!isset(self::TYPES[$type]) || isset($ids[$id])) {
                throw new \InvalidArgumentException(sprintf('Event "%s" has an unknown type or a repeated id.', $id));
            }
            $ids[$id] = true;
            $event = [
                'date' => $this->date($raw['date'] ?? null),
                'type' => $type,
                'amount' => $this->amount($raw['amount'] ?? ('adjustment' === $type ? '0' : null)),
                'description' => \is_string($raw['description'] ?? null) ? trim($raw['description']) : '',
            ];
            if ($event['date'] < $from || $event['date'] > $to) {
                throw new \InvalidArgumentException(sprintf('An event dated %s is outside the file\'s period.', $event['date']));
            }
            if ('adjustment' === $type) {
                // Reinvested income raises the cost of a holding and the
                // equalisation in it lowers it, with no cash and no units.
                $event['instrument'] = $this->instrument($raw['instrument'] ?? null, $instruments);
                $event['units'] = '0';
                $event['cost'] = $this->amount($raw['cost'] ?? null);
                $event['category'] = $raw['category'] ?? null;
                if ('0' !== $event['amount'] || '0' === $event['cost'] || !\in_array($event['category'], ['dividend', 'interest', 'foreignDividend', 'foreignInterest', 'equalisation'], true)) {
                    throw new \InvalidArgumentException(sprintf('Event "%s": an adjustment has a cost other than 0, no cash, and a category of dividend, interest, foreignDividend, foreignInterest or equalisation.', $id));
                }
                $events[] = $event;
                continue;
            }
            if (\in_array($type, ['dividend', 'interest'], true) && isset($raw['category'])) {
                // Cash income that the extractor could tell apart as UK or foreign.
                if (!\in_array($raw['category'], ['dividend', 'interest', 'foreignDividend', 'foreignInterest'], true)) {
                    throw new \InvalidArgumentException(sprintf('Event "%s": an unknown category.', $id));
                }
                $event['category'] = $raw['category'];
            }
            $sign = self::TYPES[$type][0];
            if (Decimal::sign($event['amount']) === -$sign) {
                throw new \InvalidArgumentException(sprintf('Event "%s": the sign of the amount does not fit a %s.', $id, $type));
            }
            if ('buy' === $type || 'sell' === $type) {
                $event['instrument'] = $this->instrument($raw['instrument'] ?? null, $instruments);
                $event['units'] = $this->amount($raw['units'] ?? null);
                // A buy takes cash and gives units; a sale the reverse.
                if (Decimal::sign($event['units']) !== -$sign) {
                    throw new \InvalidArgumentException(sprintf('Event "%s": the sign of the units does not fit a %s.', $id, $type));
                }
                if (isset($raw['exchangeAmount']) || isset($raw['exchangeCurrency'])) {
                    $event['exchangeAmount'] = $this->amount($raw['exchangeAmount'] ?? null);
                    $event['exchangeCurrency'] = $this->currency($raw['exchangeCurrency'] ?? null)->getCode();
                }
                $units[$event['instrument']] = Decimal::add($units[$event['instrument']] ?? '0', $event['units']);
            }
            $cash = Decimal::add($cash, $event['amount']);
            $events[] = $event;
        }

        $held = array_filter($units, static fn (string $u) => '0' !== $u);
        $expected = array_filter($closing['holdings'], static fn (string $u) => '0' !== $u);
        ksort($held);
        ksort($expected);
        if ($cash !== $closing['cash'] || $held !== $expected) {
            throw new \InvalidArgumentException('The file is inconsistent: its events do not lead from the opening to the closing position.');
        }
        $this->state->assertDatesInActiveTaxYear([$from, $to]);

        return ['currency' => $currency, 'from' => $from, 'to' => $to, 'instruments' => $instruments, 'opening' => $opening, 'closing' => $closing, 'events' => $events];
    }

    /**
     * @return array{0: array<string, mixed>, 1: array<string, mixed>} the plan
     *         to show, and what write() needs to carry it out
     */
    private function plan(Account $wrapper, array $trades, array $options): array
    {
        ['from' => $from, 'to' => $to, 'currency' => $currency, 'events' => $events] = $trades;
        $children = $this->em->getRepository(Account::class)->findBy(['parent' => $wrapper]);
        $problems = [];
        $warnings = [];

        // Which account plays which part; null means it is to be created.
        $cashAccounts = 'asset' === $wrapper->getType()
            ? [$wrapper]
            : array_values(array_filter($children, static fn (Account $a) => 'asset' === $a->getType() && $a->getCurrency()?->getCode() === $currency));
        $cash = 1 === \count($cashAccounts) ? $cashAccounts[0] : null;
        if (\count($cashAccounts) > 1) {
            $cash = array_values(array_filter($cashAccounts, static fn (Account $a) => $a->getId() === ($options['cashAccountId'] ?? null)))[0] ?? null;
            if (!$cash) {
                $problems[] = 'Choose which cash account the platform\'s money is in.';
            }
        }
        $funds = [];
        foreach ($trades['instruments'] as $id => $instrument) {
            $same = array_values(array_filter($children, static fn (Account $a) => 'investment' === $a->getType()
                && $a->getSymbol()?->getTicker() === $instrument['ticker']
                && $a->getSymbol()->getTradingCurrency()->getCode() === $currency));
            if (\count($same) > 1) {
                $problems[] = sprintf('There are %d accounts for %s in this wrapper.', \count($same), $instrument['name']);
            }
            $funds[$id] = $same[0] ?? null;
        }

        $lines = fn (?Account $a) => $a ? $this->linesOf($a) : [];
        $lineDates = [];
        $matchedLines = []; // line id => the event date it takes
        $fundMatch = [];    // event index => Line
        $cashMatch = [];    // event index => Line
        $flagged = [];
        $holdings = [];

        foreach ($trades['instruments'] as $id => $instrument) {
            $account = $funds[$id];
            $own = $lines($account);
            $opening = $trades['opening']['holdings'][$id] ?? ['units' => '0', 'cost' => '0'];
            $unitsBefore = $account?->getOpeningBalance() ?? '0';
            foreach ($own as $line) {
                if ($line->getDate() < $from) {
                    $unitsBefore = Decimal::add($unitsBefore, $line->getAmount());
                }
            }

            $items = [];
            foreach ($events as $i => $event) {
                if (($event['instrument'] ?? null) === $id) {
                    $items[$i] = ['key' => $event['units'].'|'.$this->cashValue($event), 'date' => $event['date']];
                }
            }
            $found = DateAmountMatcher::reconcile($items, array_map(
                static fn (Line $l) => ['key' => $l->getAmount().'|'.($l->getCashValue() ?? ''), 'date' => $l->getDate(), 'value' => $l->getAmount(), 'line' => $l],
                $own,
            ), $from, $to, $account ? Decimal::sub($unitsBefore, $opening['units']) : '0');

            $early = [];
            foreach ($found as $i => ['line' => $line]) {
                $fundMatch[$i] = $line;
                $matchedLines[$line->getId()] = $events[$i]['date'];
                if ($line->getDate() < $from) {
                    $unitsBefore = Decimal::sub($unitsBefore, $line->getAmount());
                    $early[$line->getId()] = true;
                }
            }

            if ($account) {
                if ($unitsBefore !== $opening['units']) {
                    $problems[] = sprintf('%s holds %s units before %s, the file says %s.', $account->getName(), $unitsBefore, $from, $opening['units']);
                } else {
                    $cost = $this->state->costBasisBefore($account, $from, $early);
                    if (Decimal::cmp(Decimal::abs(Decimal::sub($cost, $opening['cost'])), self::COST_TOLERANCE) > 0) {
                        $warnings[] = sprintf('%s cost %s before %s, the file says %s.', $account->getName(), Decimal::round($cost, 2), $from, Decimal::round($opening['cost'], 2));
                    }
                }
            }

            $closing = $trades['closing']['holdings'][$id] ?? '0';
            foreach ($own as $line) {
                if ($line->getDate() >= $from && $line->getDate() <= $to && !isset($matchedLines[$line->getId()])) {
                    $flagged[] = $this->flag($line, $account, true);
                    $closing = Decimal::add($closing, $line->getAmount());
                }
            }
            $holdings[] = ['instrument' => $id, 'name' => $account?->getName() ?? $instrument['name'], 'closing' => $closing];
        }

        // The cash side. A matched trade already linked to the right cash
        // line needs no search.
        $cashLines = $lines($cash);
        $cashIds = [];
        foreach ($cashLines as $line) {
            $cashIds[$line->getId()] = true;
        }
        $taken = [];
        foreach ($fundMatch as $i => $line) {
            foreach ($line->getTransaction()?->getLines() ?? [] as $other) {
                if (isset($cashIds[$other->getId()]) && !isset($taken[$other->getId()]) && $other->getAmount() === $events[$i]['amount']) {
                    $cashMatch[$i] = $other;
                    $taken[$other->getId()] = true;
                    break;
                }
            }
        }
        $sumBefore = $cash?->getOpeningBalance() ?? '0';
        foreach ($cashLines as $line) {
            if ($line->getDate() < $from) {
                $sumBefore = Decimal::add($sumBefore, $line->getAmount());
            }
        }
        foreach ($cashMatch as $line) {
            if ($line->getDate() < $from) {
                $sumBefore = Decimal::sub($sumBefore, $line->getAmount());
            }
        }
        $items = [];
        foreach ($events as $i => $event) {
            if (!isset($cashMatch[$i]) && '0' !== $event['amount']) {
                $items[$i] = ['key' => $event['amount'], 'date' => $event['date']];
            }
        }
        $found = DateAmountMatcher::reconcile($items, array_values(array_map(
            static fn (Line $l) => ['key' => $l->getAmount(), 'date' => $l->getDate(), 'value' => $l->getAmount(), 'line' => $l],
            array_filter($cashLines, static fn (Line $l) => !isset($taken[$l->getId()])),
        )), $from, $to, $cash ? Decimal::sub($sumBefore, $trades['opening']['cash']) : '0');
        foreach ($found as $i => ['line' => $line]) {
            $cashMatch[$i] = $line;
            if ($line->getDate() < $from) {
                $sumBefore = Decimal::sub($sumBefore, $line->getAmount());
            }
        }
        foreach ($cashMatch as $i => $line) {
            $matchedLines[$line->getId()] = $events[$i]['date'];
        }

        $ledgerOpeningCash = $cash ? $sumBefore : $trades['opening']['cash'];
        if ($ledgerOpeningCash !== $trades['opening']['cash']) {
            $problems[] = sprintf('%s holds %s before %s, the file says %s (difference %s).', $cash->getName(), $ledgerOpeningCash, $from, $trades['opening']['cash'], Decimal::sub($ledgerOpeningCash, $trades['opening']['cash']));
        }
        $ledgerClosingCash = Decimal::add($ledgerOpeningCash, Decimal::sum(array_column($events, 'amount')));
        foreach ($cashLines as $line) {
            if ($line->getDate() >= $from && $line->getDate() <= $to && !isset($matchedLines[$line->getId()])) {
                $flagged[] = $this->flag($line, $cash, false);
                $ledgerClosingCash = Decimal::add($ledgerClosingCash, $line->getAmount());
            }
        }

        // Fee and income accounts, needed only for cash movements being added.
        $needed = [];
        foreach ($events as $i => $event) {
            $kind = $this->counterKind($event);
            $adds = 'adjustment' === $event['type'] ? !isset($fundMatch[$i]) : !isset($cashMatch[$i]) && '0' !== $event['amount'];
            if ($kind && $adds) {
                $needed[$kind] = true;
            }
        }
        $counters = [];
        foreach (self::KINDS as $kind) {
            $counters[$kind] = $this->counterAccount($wrapper, $currency, $kind, $options[$kind.'AccountId'] ?? null, $events, $cashMatch, $fundMatch);
            if (isset($needed[$kind]) && !$counters[$kind]['id']) {
                $problems[] = sprintf('Choose an account for %s.', ['fee' => 'fees', 'income' => 'dividends and interest', 'bonus' => 'bonuses', 'dividend' => 'UK dividends', 'interest' => 'UK interest', 'foreignDividend' => 'foreign dividends', 'foreignInterest' => 'foreign interest', 'equalisation' => 'equalisation'][$kind]);
            }
        }

        $transfers = $this->transfers($wrapper, $children, $currency, $events, $cashMatch);

        $added = [];
        $unlinked = [];
        $matched = [];
        foreach ($events as $i => $event) {
            $isTrade = isset($event['instrument']);
            $addsFund = $isTrade && !isset($fundMatch[$i]);
            $addsCash = '0' !== $event['amount'] && !isset($cashMatch[$i]);
            $name = $isTrade ? $trades['instruments'][$event['instrument']]['name'] : null;
            if ($addsFund || $addsCash) {
                $added[] = ['event' => $i, 'name' => $name, 'addsCash' => $addsCash, 'addsUnits' => $addsFund] + $event;
            }
            // Lines of one trade that the import is not able to link.
            if ($isTrade && '0' !== $event['amount'] && !($addsFund && $addsCash)) {
                $linked = isset($fundMatch[$i], $cashMatch[$i]) && null !== $fundMatch[$i]->getTransaction()
                    && $fundMatch[$i]->getTransaction() === $cashMatch[$i]->getTransaction();
                if (!$linked) {
                    $unlinked[] = ['event' => $i, 'date' => $event['date'], 'name' => $name, 'amount' => $event['amount'], 'units' => $event['units']];
                }
            }
            // A cost adjustment already in the ledger but not linked to its income.
            if ('adjustment' === $event['type'] && isset($fundMatch[$i]) && null === $fundMatch[$i]->getTransaction()) {
                $unlinked[] = ['event' => $i, 'date' => $event['date'], 'name' => $name, 'amount' => $event['cost'], 'units' => '0'];
            }
            foreach ([['cash', $cashMatch[$i] ?? null], ['units', $fundMatch[$i] ?? null]] as [$side, $line]) {
                if ($line) {
                    $matched[] = ['event' => $i, 'side' => $side, 'lineId' => $line->getId(), 'date' => $event['date'], 'previousDate' => $line->getDate(), 'amount' => $line->getAmount(), 'description' => $line->getDescription()];
                }
            }
        }

        $accounts = [];
        $symbols = $this->em->getRepository(Symbol::class);
        if (!$cash && \count($cashAccounts) < 1) {
            $accounts[] = ['name' => 'Cash', 'instrument' => null, 'openingBalance' => $trades['opening']['cash'], 'openingCost' => null, 'newSymbol' => false];
        }
        foreach ($trades['instruments'] as $id => $instrument) {
            if (!$funds[$id]) {
                $opening = $trades['opening']['holdings'][$id] ?? null;
                $accounts[] = [
                    'name' => $instrument['name'],
                    'instrument' => $id,
                    'openingBalance' => $opening['units'] ?? null,
                    'openingCost' => $opening['cost'] ?? null,
                    'newSymbol' => null === $symbols->find(['ticker' => $instrument['ticker'], 'tradingCurrency' => $this->currency($currency)]),
                ];
            }
        }

        $plan = [
            'period' => ['from' => $from, 'to' => $to],
            'currency' => $currency,
            'newAccounts' => $accounts,
            'added' => $added,
            'matched' => $matched,
            'transfers' => array_values(array_map(static fn (int $i, Line $l) => [
                'event' => $i,
                'date' => $events[$i]['date'],
                'amount' => $events[$i]['amount'],
                'accountName' => $l->getAccount()->getName(),
                'lineId' => $l->getId(),
            ], array_keys($transfers), $transfers)),
            'unlinked' => $unlinked,
            'flagged' => $flagged,
            'holdings' => $holdings,
            'openingCash' => $trades['opening']['cash'],
            'ledgerOpeningCash' => $ledgerOpeningCash,
            'closingCash' => $trades['closing']['cash'],
            'ledgerClosingCash' => $ledgerClosingCash,
            'cashAccounts' => array_map(static fn (Account $a) => $a->getId(), $cashAccounts),
            'cashAccountId' => $cash?->getId(),
            'counters' => array_map(static fn ($c, $kind) => $c + ['needed' => isset($needed[$kind])], $counters, array_keys($counters)),
            'warnings' => $warnings,
            'problems' => $problems,
        ];
        $plan['counters'] = array_combine(array_keys($counters), $plan['counters']);
        $plan['hash'] = hash('sha256', json_encode([$wrapper->getId(), $plan], \JSON_THROW_ON_ERROR));

        return [$plan, [
            'cash' => $cash,
            'funds' => $funds,
            'counters' => $counters,
            'fundMatch' => $fundMatch,
            'cashMatch' => $cashMatch,
            'flagged' => $flagged,
            'transfers' => $transfers,
        ]];
    }

    private function write(Account $wrapper, array $trades, array $work): void
    {
        ['cash' => $cash, 'funds' => $funds, 'fundMatch' => $fundMatch, 'cashMatch' => $cashMatch] = $work;
        $currency = $this->currency($trades['currency']);
        $cash ??= $this->createAccount($wrapper, ['name' => 'Cash', 'type' => 'asset', 'currency' => $trades['currency'], 'openingBalance' => $trades['opening']['cash']]);
        foreach ($trades['instruments'] as $id => $instrument) {
            if ($funds[$id]) {
                continue;
            }
            if (!$this->em->getRepository(Symbol::class)->find(['ticker' => $instrument['ticker'], 'tradingCurrency' => $currency])) {
                $this->em->persist((new Symbol())->setTicker($instrument['ticker'])->setTradingCurrency($currency)->setName($instrument['name'])->setScale(self::UNIT_SCALE));
                $this->em->flush();
            }
            $opening = $trades['opening']['holdings'][$id] ?? null;
            $funds[$id] = $this->createAccount($wrapper, [
                'name' => $instrument['name'],
                'type' => 'investment',
                'symbolTicker' => $instrument['ticker'],
                'symbolCurrency' => $trades['currency'],
                ...($opening ? ['openingBalance' => $opening['units'], 'openingBalanceCashValue' => $opening['cost']] : []),
            ]);
        }

        $line = function (Account $account, string $amount, array $event): Line {
            $line = (new Line())->setAccount($account)->setAmount($amount)->setDate($event['date'])->setDescription($event['description']);
            $this->em->persist($line);

            return $line;
        };

        $byEvent = []; // the lines of this wrapper each event ends up as
        foreach ($trades['events'] as $i => $event) {
            $new = [];
            $unitLine = $fundMatch[$i] ?? null;
            if (isset($event['instrument']) && !$unitLine) {
                $unitLine = $line($funds[$event['instrument']], $event['units'], $event);
                // No cash value at all for a trade that cost nothing: a zero
                // one would mark the whole holding's value to zero.
                if ('0' !== $event['amount'] || 'adjustment' === $event['type']) {
                    $unitLine->setCashValue($this->cashValue($event))->setCashCurrency($currency);
                }
                if (isset($event['exchangeAmount'])) {
                    $unitLine->setExchangeAmount($event['exchangeAmount'])->setExchangeCurrency($this->currency($event['exchangeCurrency']));
                }
                $new[] = $unitLine;
                if ('adjustment' === $event['type']) {
                    $counter = $this->em->getRepository(Account::class)->find($work['counters'][$event['category']]['id']);
                    $new[] = $line($counter, Decimal::neg($event['cost']), $event);
                }
            }
            $cashLine = $cashMatch[$i] ?? null;
            if (!$cashLine && '0' !== $event['amount']) {
                $cashLine = $line($cash, $event['amount'], $event);
                $new[] = $cashLine;
                $kind = $this->counterKind($event);
                if ($kind) {
                    $counter = $this->em->getRepository(Account::class)->find($work['counters'][$kind]['id']);
                    $new[] = $line($counter, Decimal::neg($event['amount']), $event);
                }
            }
            // Only lines added here are linked, and only to each other.
            if (\count($new) > 1) {
                $transaction = (new Transaction())->setId(bin2hex(random_bytes(8)));
                $this->em->persist($transaction);
                foreach ($new as $added) {
                    $transaction->addLine($added);
                }
            }
            if (isset($work['transfers'][$i])) {
                $transaction = (new Transaction())->setId(bin2hex(random_bytes(8)));
                $this->em->persist($transaction);
                $transaction->addLine($cashLine);
                $transaction->addLine($work['transfers'][$i]);
            }
            foreach ([$unitLine, $cashLine] as $own) {
                if ($own) {
                    $own->setDate($event['date']);
                    $byEvent[$i][] = $own;
                }
            }
        }

        // On each date the file touches, per account: its lines first, in
        // file order, then those it doesn't have, keeping their order.
        $days = [];
        foreach ($byEvent as $own) {
            foreach ($own as $l) {
                $days[$l->getAccount()->getId().' '.$l->getDate()][] = $l;
            }
        }
        foreach ($work['flagged'] as $flagged) {
            $key = $flagged['accountId'].' '.$flagged['date'];
            if (isset($days[$key])) {
                $days[$key][] = $this->em->getRepository(Line::class)->find($flagged['lineId']);
            }
        }
        foreach ($days as $day) {
            if (\count($day) < 2) {
                continue;
            }
            foreach ($day as $order => $l) {
                if (($l->getLineOrder() ?? 0) !== $order) {
                    $l->setLineOrder($order);
                }
            }
        }
    }

    /**
     * The other side of money moved between two of the holder's ISAs: an
     * unlinked line on another ISA account with the opposite amount on the same
     * day. Left unlinked, each side would count as new money or a withdrawal.
     *
     * @return array<int, Line> event index => the other account's line
     */
    private function transfers(Account $target, array $children, string $currency, array $events, array $cashMatch): array
    {
        if (!$target->getIsaKind()) {
            return [];
        }
        $own = [$target->getId() => true];
        foreach ($children as $child) {
            $own[$child->getId()] = true;
        }

        $transfers = [];
        $taken = [];
        foreach ($events as $i => $event) {
            if (!\in_array($event['type'], ['deposit', 'withdrawal'], true) || '0' === $event['amount']) {
                continue;
            }
            // A cash line already here and linked has its other side.
            if (isset($cashMatch[$i]) && null !== $cashMatch[$i]->getTransaction()) {
                continue;
            }
            $others = $this->em->getRepository(Line::class)->findBy(['date' => $event['date'], 'amount' => Decimal::neg($event['amount'])], ['id' => 'ASC']);
            foreach ($others as $line) {
                $account = $line->getAccount();
                if (isset($taken[$line->getId()]) || isset($own[$account->getId()]) || null !== $line->getTransaction()
                    || !$account->getIsaKind() || 'asset' !== $account->getType() || $account->getCurrency()?->getCode() !== $currency) {
                    continue;
                }
                $taken[$line->getId()] = true;
                $transfers[$i] = $line;
                break;
            }
        }

        return $transfers;
    }

    /**
     * The account for one kind of counter line: the one asked for, else the
     * one this file's already imported movements of that kind are linked to,
     * else the only one there is.
     *
     * @return array{id: ?string, choices: list<string>}
     */
    private function counterAccount(Account $wrapper, string $currency, string $kind, mixed $chosen, array $events, array $cashMatch, array $fundMatch): array
    {
        $type = match ($kind) {
            'fee' => 'expense',
            'income', 'dividend', 'interest', 'foreignDividend', 'foreignInterest', 'equalisation' => $wrapper->getIsaKind() ? 'isa-income' : 'income',
            default => 'income',
        };
        $choices = array_values(array_map(
            static fn (Account $a) => $a->getId(),
            array_filter($this->em->getRepository(Account::class)->findBy(['type' => $type], ['name' => 'ASC']), static fn (Account $a) => $a->getCurrency()?->getCode() === $currency),
        ));
        if (null !== $chosen && '' !== $chosen) {
            if (!\in_array($chosen, $choices, true)) {
                throw new \InvalidArgumentException(sprintf('The account for %s must be a %s %s account.', $kind, $currency, $type));
            }

            return ['id' => $chosen, 'choices' => $choices];
        }
        // An adjustment already imported sits on its fund's line, not on cash.
        foreach ([[$cashMatch, false], [$fundMatch, true]] as [$matched, $onFund]) {
            foreach ($matched as $i => $line) {
                if ($this->counterKind($events[$i]) !== $kind || ('adjustment' === $events[$i]['type']) !== $onFund) {
                    continue;
                }
                foreach ($line->getTransaction()?->getLines() ?? [] as $other) {
                    if (\in_array($other->getAccount()->getId(), $choices, true)) {
                        return ['id' => $other->getAccount()->getId(), 'choices' => $choices];
                    }
                }
            }
        }

        return ['id' => 1 === \count($choices) ? $choices[0] : null, 'choices' => $choices];
    }

    private function createAccount(Account $wrapper, array $data): Account
    {
        $id = bin2hex(random_bytes(8));
        $this->state->upsertAccount($id, $data + [
            'parentId' => $wrapper->getId(),
            ...('stocks-shares-isa' === $wrapper->getIsaKind() ? ['isaKind' => 'stocks-shares-isa'] : []),
        ]);

        return $this->em->getRepository(Account::class)->find($id);
    }

    /** @return list<Line> in ledger order */
    private function linesOf(Account $account): array
    {
        $lines = $this->em->getRepository(Line::class)->findBy(['account' => $account]);
        usort($lines, static fn (Line $a, Line $b) => [$a->getDate(), $a->getLineOrder() ?? 0, $a->getId()] <=> [$b->getDate(), $b->getLineOrder() ?? 0, $b->getId()]);

        return $lines;
    }

    private function flag(Line $line, Account $account, bool $units): array
    {
        return ['lineId' => $line->getId(), 'accountId' => $account->getId(), 'accountName' => $account->getName(), 'date' => $line->getDate(), 'amount' => $line->getAmount(), 'units' => $units, 'description' => $line->getDescription()];
    }

    /** The kind of account an event's counter line goes to, if it has one. */
    private function counterKind(array $event): ?string
    {
        return 'adjustment' === $event['type'] ? $event['category'] : ($event['category'] ?? self::TYPES[$event['type']][1]);
    }

    /** A trade's cash side as tagged on the unit line: mirrors the units' sign. */
    private function cashValue(array $event): string
    {
        if ('adjustment' === $event['type']) {
            return $event['cost'];
        }

        return '0' === $event['amount'] ? '' : Decimal::neg($event['amount']);
    }

    /** @return list<array<string, mixed>> */
    private function entries(mixed $value): array
    {
        if (!\is_array($value) || !array_is_list($value) || array_filter($value, static fn ($v) => !\is_array($v))) {
            throw new \InvalidArgumentException('The file has a missing or malformed list.');
        }

        return $value;
    }

    private function instrument(mixed $id, array $instruments): string
    {
        if (!\is_string($id) || !isset($instruments[$id])) {
            throw new \InvalidArgumentException('The file names an instrument it does not list.');
        }

        return $id;
    }

    private function text(mixed $value, string $what, int $max): string
    {
        if (!\is_string($value) || '' === trim($value) || mb_strlen($value) > $max) {
            throw new \InvalidArgumentException(sprintf('The file has a missing or overlong %s.', $what));
        }

        return trim($value);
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
