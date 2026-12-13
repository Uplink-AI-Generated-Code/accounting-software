<?php

namespace App\Tests\Service;

use App\Entity\Account;
use App\Entity\Currency;
use App\Entity\Line;
use App\Entity\Symbol;
use App\Entity\Transaction;
use App\Service\IsaAllowanceService;
use Doctrine\ORM\EntityManagerInterface;
use Symfony\Bundle\FrameworkBundle\Test\KernelTestCase;

/**
 * Covers the specific behaviors CLAUDE.md flags as easy to get wrong —
 * particularly the flexible-ISA lot tracking, which was once "simplified"
 * back to deposits-minus-withdrawals and produced wrong (negative)
 * numbers. These tests exist to catch that regression, not to exhaustively
 * cover every rule.
 */
class IsaAllowanceServiceTest extends KernelTestCase
{
    private EntityManagerInterface $em;
    private IsaAllowanceService $isa;

    protected function setUp(): void
    {
        self::bootKernel();
        $container = static::getContainer();
        $this->em = $container->get(EntityManagerInterface::class);
        $this->isa = $container->get(IsaAllowanceService::class);

        // Start each test from an empty database. Reference data
        // (currency/symbol/institution) isn't wiped here — it's shared,
        // not owned per-test the way account/line/transactions are — so
        // ensureCurrency() below only inserts GBP once, the first time.
        $connection = $this->em->getConnection();
        $connection->executeStatement('DELETE FROM line');
        $connection->executeStatement('DELETE FROM transactions');
        $connection->executeStatement('DELETE FROM account');
        $this->ensureCurrency('GBP', 2);
    }

    private function ensureCurrency(string $code, int $scale): Currency
    {
        $currency = $this->em->getRepository(Currency::class)->find($code);
        if (!$currency) {
            $currency = (new Currency())->setCode($code)->setScale($scale);
            $this->em->persist($currency);
            $this->em->flush();
        }

        return $currency;
    }

    private function ensureSymbol(string $ticker, string $tradingCurrency = 'GBP', int $scale = 1000000): Symbol
    {
        $currency = $this->em->getRepository(Currency::class)->find($tradingCurrency);
        $symbol = $this->em->getRepository(Symbol::class)->find(['ticker' => $ticker, 'tradingCurrency' => $currency]);
        if (!$symbol) {
            $symbol = (new Symbol())
                ->setTicker($ticker)
                ->setName($ticker)
                ->setScale($scale)
                ->setTradingCurrency($currency);
            $this->em->persist($symbol);
            $this->em->flush();
        }

        return $symbol;
    }

    private function makeAccount(string $id, array $overrides = []): Account
    {
        $a = new Account();
        $a->setId($id);
        $a->setName($overrides['name'] ?? $id);
        $a->setType($overrides['type'] ?? 'asset');
        $a->setCurrency($this->em->getRepository(Currency::class)->find($overrides['currency'] ?? 'GBP'));
        $a->setOpeningBalance($overrides['openingBalance'] ?? '0');
        $a->setIsaKind($overrides['isaKind'] ?? null);
        $a->setParent($overrides['parent'] ?? null);
        $a->setFlexible($overrides['flexible'] ?? null);
        $this->em->persist($a);

        return $a;
    }

    /** @param array<int, array{account: Account, amount: string, date: string}> $lines */
    private function makeTransaction(string $id, array $lines): void
    {
        $t = new Transaction();
        $t->setId($id);
        $this->em->persist($t);
        foreach ($lines as $i => $spec) {
            $l = new Line();
            $t->addLine($l); // keeps Transaction's in-memory collection in sync — see LedgerStateService::hydrateLine()
            $l->setAccount($spec['account']);
            $l->setAmount($spec['amount']);
            $l->setDate($spec['date']);
            $l->setDescription($spec['description'] ?? '');
            $this->em->persist($l);
        }
    }

    // A standalone line — no Transaction at all, the actual shape an
    // unmatched deposit/withdrawal has under the current model (unlike
    // makeTransaction(), which wraps even a single line in a real
    // Transaction — still useful for exercising the "somehow a 1-line
    // Transaction exists anyway" case, since isExternalLine() treats the
    // two identically).
    private function makeStandaloneLine(Account $account, string $amount, string $date): void
    {
        $l = new Line();
        $l->setAccount($account);
        $l->setAmount($amount);
        $l->setDate($date);
        $l->setDescription('');
        $this->em->persist($l);
    }

    // A standalone line on an investment account, tagged with a
    // `cashValue` — the shape a directly-bought (not linked to a cash
    // leg) holding inside a Stocks & Shares ISA takes. `amount` here is
    // units, not cash, so the pool tracking must read `cashValue` instead.
    private function makeStandaloneInvestmentLine(Account $account, string $units, string $cashValue, string $date): void
    {
        $l = new Line();
        $l->setAccount($account);
        $l->setAmount($units);
        $l->setCashValue($cashValue);
        $l->setDate($date);
        $l->setDescription('');
        $this->em->persist($l);
    }

    public function testStandaloneInvestmentLineInsideIsaWrapperUsesCashValueNotUnits(): void
    {
        $wrapper = $this->makeAccount('isaWrapper', ['type' => 'investment-parent', 'isaKind' => 'stocks-shares-isa', 'flexible' => false]);
        $symbol = $this->ensureSymbol('ACME');
        $holding = $this->makeAccount('isaHolding', [
            'type' => 'investment',
            'parent' => $wrapper,
        ]);
        $holding->setSymbol($symbol);

        // 1.5 units bought for £30 — a standalone line, no linked cash
        // counterpart. Using raw `amount` (1.5 units) instead of
        // `cashValue` (£30) would produce a wrong allowance figure.
        $this->makeStandaloneInvestmentLine($holding, '1.5', '30', '2026-05-01');
        $this->em->flush();

        $usage = $this->isa->computeUsage(2026);

        self::assertSame('30', $usage['byKind']['stocks-shares-isa']);
        self::assertSame('30', $usage['total']);
    }

    public function testNonFlexibleDepositCountsAndWithdrawalNeverReducesUsage(): void
    {
        // Standalone lines — no Transaction wrapper — specifically to
        // exercise IsaAllowanceService's own standalone-line branch
        // (transactionsTouching() has to go find these separately from
        // real Transactions).
        $isa = $this->makeAccount('isa1', ['isaKind' => 'cash-isa', 'flexible' => false]);
        $this->makeStandaloneLine($isa, '5000', '2026-05-01');
        $this->makeStandaloneLine($isa, '-1000', '2026-06-01');
        $this->em->flush();

        $usage = $this->isa->computeUsage(2026);

        self::assertSame('5000', $usage['byKind']['cash-isa']);
        self::assertSame('5000', $usage['total']);
    }

    public function testTransferBetweenOwnIsasDoesNotCountAsNewSubscription(): void
    {
        $isaA = $this->makeAccount('isaA', ['isaKind' => 'cash-isa', 'flexible' => false]);
        $isaB = $this->makeAccount('isaB', ['isaKind' => 'innovative-finance-isa', 'flexible' => false]);
        // A single transaction moving money from isaA to isaB — both legs
        // are ISA-tagged, so isExternalLine must treat this as a transfer,
        // not a subscription, on either side.
        $this->makeTransaction('t1', [
            ['account' => $isaA, 'amount' => '-2000', 'date' => '2026-05-01'],
            ['account' => $isaB, 'amount' => '2000', 'date' => '2026-05-01'],
        ]);
        $this->em->flush();

        $usage = $this->isa->computeUsage(2026);

        self::assertSame('0', $usage['byKind']['cash-isa']);
        self::assertSame('0', $usage['byKind']['innovative-finance-isa']);
        self::assertSame('0', $usage['total']);
    }

    public function testFlexibleWithdrawalThisYearIsReplaceableIntoAnyFlexibleIsa(): void
    {
        $isaA = $this->makeAccount('isaA', ['isaKind' => 'cash-isa', 'flexible' => true]);
        $isaB = $this->makeAccount('isaB', ['isaKind' => 'innovative-finance-isa', 'flexible' => true]);
        $external = $this->makeAccount('bank', ['type' => 'asset']);

        // Deposit 5000 into isaA, withdraw 2000 from isaA, then deposit
        // 2000 into the *different* flexible ISA (isaB). The withdrawal
        // was this year's own money, so it's replaceable anywhere — this
        // must NOT be double-counted as a fresh subscription.
        $this->makeTransaction('t1', [
            ['account' => $isaA, 'amount' => '5000', 'date' => '2026-05-01'],
            ['account' => $external, 'amount' => '-5000', 'date' => '2026-05-01'],
        ]);
        $this->makeTransaction('t2', [
            ['account' => $isaA, 'amount' => '-2000', 'date' => '2026-06-01'],
            ['account' => $external, 'amount' => '2000', 'date' => '2026-06-01'],
        ]);
        $this->makeTransaction('t3', [
            ['account' => $isaB, 'amount' => '2000', 'date' => '2026-07-01'],
            ['account' => $external, 'amount' => '-2000', 'date' => '2026-07-01'],
        ]);
        $this->em->flush();

        $usage = $this->isa->computeUsage(2026);

        // Net new money is still just the original 5000 — none of it
        // should ever go negative or double-count.
        self::assertSame('3000', $usage['byKind']['cash-isa']);
        self::assertSame('2000', $usage['byKind']['innovative-finance-isa']);
        self::assertSame('5000', $usage['total']);
    }

    public function testFlexiblePriorYearMoneyIsOnlyReplaceableIntoTheSameIsa(): void
    {
        $isaA = $this->makeAccount('isaA', ['isaKind' => 'cash-isa', 'flexible' => true, 'openingBalance' => '10000']);
        $isaB = $this->makeAccount('isaB', ['isaKind' => 'innovative-finance-isa', 'flexible' => true]);
        $external = $this->makeAccount('bank', ['type' => 'asset']);

        // isaA's 10000 opening balance predates this tax year entirely
        // (no deposit transaction in-year for it). Withdraw 3000 from it,
        // then deposit 3000 into a *different* flexible ISA — prior-year
        // money is only replaceable back into the same ISA, so this must
        // count as a brand new subscription for isaB, and isaA's own
        // usage must stay at 0 (nothing new went back into isaA itself).
        $this->makeTransaction('t1', [
            ['account' => $isaA, 'amount' => '-3000', 'date' => '2026-05-01'],
            ['account' => $external, 'amount' => '3000', 'date' => '2026-05-01'],
        ]);
        $this->makeTransaction('t2', [
            ['account' => $isaB, 'amount' => '3000', 'date' => '2026-06-01'],
            ['account' => $external, 'amount' => '-3000', 'date' => '2026-06-01'],
        ]);
        $this->em->flush();

        $usage = $this->isa->computeUsage(2026);

        self::assertSame('0', $usage['byKind']['cash-isa']);
        self::assertSame('3000', $usage['byKind']['innovative-finance-isa']);
        self::assertSame('3000', $usage['total']);

        // Replacing it back into the *same* ISA instead must NOT count as
        // a new subscription.
        $this->makeTransaction('t3', [
            ['account' => $isaA, 'amount' => '3000', 'date' => '2026-07-01'],
            ['account' => $external, 'amount' => '-3000', 'date' => '2026-07-01'],
        ]);
        $this->em->flush();

        $usage2 = $this->isa->computeUsage(2026);
        self::assertSame('0', $usage2['byKind']['cash-isa']);
    }

    public function testTransferIntoFlexibleIsaThenWithdrawnAndReplacedDoesNotDoubleCount(): void
    {
        $isaC = $this->makeAccount('isaC', ['isaKind' => 'cash-isa', 'flexible' => false]);
        $isaA = $this->makeAccount('isaA', ['isaKind' => 'innovative-finance-isa', 'flexible' => true]);
        $external = $this->makeAccount('bank', ['type' => 'asset']);

        // Subscribe 20000 into a non-flexible ISA...
        $this->makeTransaction('t1', [
            ['account' => $isaC, 'amount' => '20000', 'date' => '2026-05-01'],
            ['account' => $external, 'amount' => '-20000', 'date' => '2026-05-01'],
        ]);
        // ...then transfer the whole balance into a *flexible* ISA. This
        // is not a new subscription, but the money's replacement rights
        // must travel with it, or the withdraw/redeposit below would
        // wrongly look like a fresh subscription — this exact scenario
        // shipped as a real bug (an ISA-to-ISA transfer's money vanished
        // from the flexible pool tracking entirely).
        $this->makeTransaction('t2', [
            ['account' => $isaC, 'amount' => '-20000', 'date' => '2026-06-01'],
            ['account' => $isaA, 'amount' => '20000', 'date' => '2026-06-01'],
        ]);
        // Withdraw part of it back out to the bank...
        $this->makeTransaction('t3', [
            ['account' => $isaA, 'amount' => '-8000', 'date' => '2026-07-01'],
            ['account' => $external, 'amount' => '8000', 'date' => '2026-07-01'],
        ]);
        // ...then put it straight back into the same flexible ISA.
        $this->makeTransaction('t4', [
            ['account' => $isaA, 'amount' => '8000', 'date' => '2026-08-01'],
            ['account' => $external, 'amount' => '-8000', 'date' => '2026-08-01'],
        ]);
        $this->em->flush();

        $usage = $this->isa->computeUsage(2026);

        self::assertSame('20000', $usage['byKind']['cash-isa']);
        self::assertSame('0', $usage['byKind']['innovative-finance-isa']);
        self::assertSame('20000', $usage['total']);
    }

    public function testMoneyMovedWithinOneIsaStaysThisYearsSubscription(): void
    {
        $isa = $this->makeAccount('isa', ['isaKind' => 'innovative-finance-isa', 'flexible' => true]);
        $external = $this->makeAccount('bank', ['type' => 'asset']);
        $wrapper = $this->makeAccount('wrap', ['type' => 'investment-parent', 'isaKind' => 'stocks-shares-isa', 'flexible' => true]);
        $cash = $this->makeAccount('wrapCash', ['isaKind' => 'stocks-shares-isa']);
        $other = $this->makeAccount('wrapOther', ['isaKind' => 'stocks-shares-isa']);
        $cash->setParent($wrapper);
        $other->setParent($wrapper);

        $this->makeTransaction('t1', [
            ['account' => $cash, 'amount' => '1000', 'date' => '2026-05-01'],
            ['account' => $external, 'amount' => '-1000', 'date' => '2026-05-01'],
        ]);
        // Between two accounts of the same wrapper, as a purchase is.
        $this->makeTransaction('t2', [
            ['account' => $cash, 'amount' => '-600', 'date' => '2026-05-02'],
            ['account' => $other, 'amount' => '600', 'date' => '2026-05-02'],
        ]);
        $this->em->flush();

        $usage = $this->isa->computeUsage(2026);

        self::assertSame('1000', $usage['byKind']['stocks-shares-isa']);
        self::assertSame('1000', $usage['total']);
    }

    public function testThisYearsMoneyTransferredBetweenFlexibleIsasStillCounts(): void
    {
        $isaA = $this->makeAccount('isaA', ['isaKind' => 'cash-isa', 'flexible' => true]);
        $isaB = $this->makeAccount('isaB', ['isaKind' => 'innovative-finance-isa', 'flexible' => true]);
        $external = $this->makeAccount('bank', ['type' => 'asset']);

        $this->makeTransaction('t1', [
            ['account' => $isaA, 'amount' => '1000', 'date' => '2026-05-01'],
            ['account' => $external, 'amount' => '-1000', 'date' => '2026-05-01'],
        ]);
        $this->makeTransaction('t2', [
            ['account' => $isaA, 'amount' => '-400', 'date' => '2026-06-01'],
            ['account' => $isaB, 'amount' => '400', 'date' => '2026-06-01'],
        ]);
        $this->em->flush();

        $usage = $this->isa->computeUsage(2026);

        self::assertSame('600', $usage['byKind']['cash-isa']);
        self::assertSame('400', $usage['byKind']['innovative-finance-isa']);
        self::assertSame('1000', $usage['total']);
    }

    protected function tearDown(): void
    {
        parent::tearDown();
        unset($this->em, $this->isa);
    }
}
