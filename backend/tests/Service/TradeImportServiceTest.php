<?php

namespace App\Tests\Service;

use App\Entity\Account;
use App\Entity\Currency;
use App\Money\Decimal;
use App\Service\LedgerStateService;
use App\Service\StalePlanException;
use App\Service\TradeImportService;
use Doctrine\ORM\EntityManagerInterface;
use Symfony\Bundle\FrameworkBundle\Test\KernelTestCase;

class TradeImportServiceTest extends KernelTestCase
{
    private const FUND = 'GB0000000001';

    private EntityManagerInterface $em;
    private LedgerStateService $state;
    private TradeImportService $import;

    protected function setUp(): void
    {
        self::bootKernel();
        $c = static::getContainer();
        $this->em = $c->get(EntityManagerInterface::class);
        $this->state = $c->get(LedgerStateService::class);
        $this->import = $c->get(TradeImportService::class);
        $conn = $this->em->getConnection();
        foreach (['line_tag', 'line', 'transactions'] as $t) {
            $conn->executeStatement("DELETE FROM $t");
        }
        $conn->executeStatement('DELETE FROM account WHERE parent_id IS NOT NULL');
        $conn->executeStatement('DELETE FROM account');
        $conn->executeStatement('DELETE FROM symbol');
        if (!$this->em->getRepository(Currency::class)->find('GBP')) {
            $this->em->persist((new Currency())->setCode('GBP')->setScale(2));
            $this->em->flush();
        }
        $this->state->upsertAccount('wrapper', ['name' => 'Platform', 'type' => 'investment-parent']);
        $this->state->upsertAccount('fees', ['name' => 'Fees', 'type' => 'expense', 'currency' => 'GBP']);
        $this->state->upsertAccount('dividends', ['name' => 'Dividends', 'type' => 'income', 'currency' => 'GBP']);
    }

    private function wrapper(string $id = 'wrapper'): Account
    {
        return $this->em->getRepository(Account::class)->find($id);
    }

    /**
     * @param list<array<string, string>> $events
     * @param array<string, mixed>        $opening
     */
    private function file(array $events, array $opening = ['cash' => '0', 'holdings' => []]): array
    {
        $cash = $opening['cash'];
        $units = array_column($opening['holdings'], 'units', 'instrument');
        foreach ($events as $i => &$event) {
            $event += ['id' => "R$i", 'description' => "bank $i"];
            $cash = Decimal::add($cash, $event['amount']);
            if (isset($event['units'])) {
                $event += ['instrument' => self::FUND];
                $units[$event['instrument']] = Decimal::add($units[$event['instrument']] ?? '0', $event['units']);
            }
        }
        unset($event);
        $dates = array_column($events, 'date');

        return [
            'version' => 1, 'kind' => 'trades', 'currency' => 'GBP',
            'period' => ['from' => min($dates), 'to' => max($dates)],
            'opening' => $opening,
            'closing' => ['cash' => $cash, 'holdings' => array_map(static fn ($u, $k) => ['instrument' => $k, 'units' => $u], $units, array_keys($units))],
            'instruments' => [['id' => self::FUND, 'name' => 'Example Fund', 'currency' => 'GBP']],
            'events' => $events,
        ];
    }

    private static function event(string $date, string $type, string $amount, ?string $units = null): array
    {
        return ['date' => $date, 'type' => $type, 'amount' => $amount] + (null === $units ? [] : ['units' => $units]);
    }

    private function history(): array
    {
        return $this->file([
            self::event('2026-05-01', 'deposit', '100'),
            self::event('2026-05-02', 'buy', '-30', '3'),
            self::event('2026-05-03', 'sell', '11', '-1'),
            self::event('2026-05-04', 'fee', '-0.5'),
            self::event('2026-05-05', 'dividend', '0.25'),
        ]);
    }

    private function run_(array $file, array $options = [], string $wrapper = 'wrapper'): array
    {
        $plan = $this->import->preview($this->wrapper($wrapper), $file, $options);
        $this->import->apply($this->wrapper($wrapper), $file, $options, $plan['hash']);

        return $plan;
    }

    /** @return array<string, array<string, mixed>> account name => its stats */
    private function accounts(): array
    {
        $this->em->clear();

        return array_column($this->state->accountsWithStats(), null, 'name');
    }

    private function lineCount(): int
    {
        return (int) $this->em->getConnection()->fetchOne('SELECT COUNT(*) FROM line');
    }

    public function testFirstImportCreatesTheAccountsAndLinkedPairs(): void
    {
        $plan = $this->run_($this->history());

        self::assertSame(['Cash', 'Example Fund'], array_column($plan['newAccounts'], 'name'));
        $accounts = $this->accounts();
        self::assertSame('80.75', $accounts['Cash']['balance']);
        self::assertSame('2', $accounts['Example Fund']['balance']);
        self::assertSame('20', $accounts['Example Fund']['costBasis']);
        self::assertSame('0.5', $accounts['Fees']['balance']);
        self::assertSame('-0.25', $accounts['Dividends']['balance']);
        // Everything but the deposit is balanced and linked.
        self::assertSame(1, $accounts['Cash']['imbalancedLineCount']);
        self::assertArrayNotHasKey('imbalancedLineCount', $accounts['Example Fund']);
    }

    public function testASecondImportAndALongerFileOnlyAddWhatIsNew(): void
    {
        $this->run_($this->history());
        $count = $this->lineCount();
        $again = $this->run_($this->history());
        self::assertSame([], $again['added']);
        self::assertSame([], $again['unlinked']);
        self::assertSame([], $again['newAccounts']);
        self::assertSame($count, $this->lineCount());

        $longer = $this->history();
        $events = $longer['events'];
        $events[] = self::event('2026-05-06', 'fee', '-0.25');
        $plan = $this->run_($this->file($events));
        self::assertCount(1, $plan['added']);
        // The fee account is the one the earlier fee is linked to.
        self::assertSame('fees', $plan['counters']['fee']['id']);
        self::assertSame($count + 2, $this->lineCount());
    }

    public function testOpeningPositionSetsNewAccountsAndMustMatchExistingOnes(): void
    {
        $opening = ['cash' => '5', 'holdings' => [['instrument' => self::FUND, 'units' => '3', 'cost' => '30']]];
        $this->run_($this->file([self::event('2026-05-03', 'sell', '11', '-1')], $opening));
        $accounts = $this->accounts();
        self::assertSame('16', $accounts['Cash']['balance']);
        self::assertSame('2', $accounts['Example Fund']['balance']);
        self::assertSame('20', $accounts['Example Fund']['costBasis']);

        $wrong = $this->file([self::event('2026-05-10', 'sell', '11', '-1')], ['cash' => '9', 'holdings' => [['instrument' => self::FUND, 'units' => '7', 'cost' => '70']]]);
        $plan = $this->import->preview($this->wrapper(), $wrong);
        self::assertCount(2, $plan['problems']);
        $this->expectException(\InvalidArgumentException::class);
        $this->import->apply($this->wrapper(), $wrong, [], $plan['hash']);
    }

    public function testTypedDepositAndTradeAreMatchedAndKeepTheirDescriptions(): void
    {
        $this->state->upsertAccount('cash', ['name' => 'Money', 'type' => 'asset', 'currency' => 'GBP', 'parentId' => 'wrapper']);
        $this->state->applyLedgerOperations([
            ['op' => 'createLine', 'accountId' => 'cash', 'amount' => '100', 'date' => '2026-04-29', 'description' => 'top up'],
        ]);
        $file = $this->file([self::event('2026-05-01', 'deposit', '100'), self::event('2026-05-02', 'buy', '-30', '3')]);
        $plan = $this->run_($file);

        self::assertCount(1, $plan['matched']);
        self::assertCount(1, $plan['added']);
        $dates = $this->em->getConnection()->fetchAllKeyValue("SELECT description, date FROM line WHERE account_id = 'cash'");
        self::assertSame(['top up' => '2026-05-01', 'bank 1' => '2026-05-02'], $dates);
    }

    public function testATradeThatCostNothingGetsNoCashSide(): void
    {
        $this->run_($this->file([
            self::event('2026-05-01', 'deposit', '30'),
            self::event('2026-05-02', 'buy', '-30', '3'),
            self::event('2026-05-03', 'buy', '0', '0.001'),
        ]));

        $fund = $this->accounts()['Example Fund'];
        self::assertSame('3.001', $fund['balance']);
        self::assertSame('30.01', Decimal::round($fund['portfolioValue'], 2));
        self::assertSame([], $this->run_($this->file([
            self::event('2026-05-01', 'deposit', '30'),
            self::event('2026-05-02', 'buy', '-30', '3'),
            self::event('2026-05-03', 'buy', '0', '0.001'),
        ]))['added']);
    }

    private static function adjustment(string $date, string $cost, string $category = 'dividend'): array
    {
        return ['date' => $date, 'type' => 'adjustment', 'amount' => '0', 'instrument' => self::FUND, 'cost' => $cost, 'category' => $category];
    }

    private function withAdjustments(): array
    {
        return $this->file([
            self::event('2026-05-01', 'deposit', '100'),
            self::event('2026-05-02', 'buy', '-30', '3'),
            self::adjustment('2026-05-10', '0.6'),
            self::adjustment('2026-05-10', '-0.26', 'equalisation'),
            self::adjustment('2026-05-11', '1', 'interest'),
        ]);
    }

    public function testACostAdjustmentChangesOnlyTheCostAndLinksToItsIncome(): void
    {
        $this->state->upsertAccount('interest', ['name' => 'Interest', 'type' => 'income', 'currency' => 'GBP']);
        $this->state->upsertAccount('equalisation', ['name' => 'Equalisation', 'type' => 'income', 'currency' => 'GBP']);
        $options = ['dividendAccountId' => 'dividends', 'interestAccountId' => 'interest', 'equalisationAccountId' => 'equalisation'];
        $plan = $this->run_($this->withAdjustments(), $options);

        self::assertCount(5, $plan['added']);
        $accounts = $this->accounts();
        self::assertSame('3', $accounts['Example Fund']['balance']);
        self::assertSame('31.34', $accounts['Example Fund']['costBasis']);
        // Mark to last trade: the adjustments do not move the value.
        self::assertSame('30', $accounts['Example Fund']['portfolioValue']);
        // The equalisation does not reduce the dividends: it has its own account.
        self::assertSame('-0.6', $accounts['Dividends']['balance']);
        self::assertSame('0.26', $accounts['Equalisation']['balance']);
        self::assertSame('-1', $accounts['Interest']['balance']);
        self::assertArrayNotHasKey('imbalancedLineCount', $accounts['Example Fund']);
        self::assertArrayNotHasKey('imbalancedLineCount', $accounts['Dividends']);

        // Again: nothing new, and the accounts are found from the lines.
        $count = $this->lineCount();
        $again = $this->run_($this->withAdjustments());
        self::assertSame([], $again['added']);
        self::assertSame([], $again['unlinked']);
        self::assertSame('dividends', $again['counters']['dividend']['id']);
        self::assertSame('interest', $again['counters']['interest']['id']);
        self::assertSame('equalisation', $again['counters']['equalisation']['id']);
        self::assertSame($count, $this->lineCount());
    }

    public function testForeignIncomeGoesToItsOwnAccount(): void
    {
        $this->state->upsertAccount('foreign', ['name' => 'Foreign interest', 'type' => 'income', 'currency' => 'GBP']);
        $file = $this->file([
            self::event('2026-05-01', 'deposit', '100'),
            self::event('2026-05-02', 'buy', '-30', '3'),
            self::adjustment('2026-05-10', '0.5', 'foreignInterest'),
        ]);
        $plan = $this->import->preview($this->wrapper(), $file);
        self::assertContains('Choose an account for foreign interest.', $plan['problems']);

        $this->run_($file, ['foreignInterestAccountId' => 'foreign']);
        $accounts = $this->accounts();
        self::assertSame('-0.5', $accounts['Foreign interest']['balance']);
        self::assertSame('30.5', $accounts['Example Fund']['costBasis']);
    }

    public function testACashPayoutTheExtractorToldApartGoesToThatAccount(): void
    {
        $this->state->upsertAccount('uk-interest', ['name' => 'UK interest', 'type' => 'income', 'currency' => 'GBP']);
        $file = $this->file([
            self::event('2026-05-01', 'deposit', '100'),
            self::event('2026-05-02', 'dividend', '1.64') + ['category' => 'interest'],
        ]);
        $plan = $this->import->preview($this->wrapper(), $file);
        self::assertContains('Choose an account for UK interest.', $plan['problems']);
        self::assertFalse($plan['counters']['income']['needed']);

        $this->run_($file, ['interestAccountId' => 'uk-interest']);
        self::assertSame('-1.64', $this->accounts()['UK interest']['balance']);
        // Found again from the line itself.
        self::assertSame('uk-interest', $this->run_($file)['counters']['interest']['id']);
    }

    public function testAnAdjustmentNeedsItsIncomeAccountOnlyWhenItIsAdded(): void
    {
        $this->state->upsertAccount('interest', ['name' => 'Interest', 'type' => 'income', 'currency' => 'GBP']);
        $plan = $this->import->preview($this->wrapper(), $this->withAdjustments());
        self::assertContains('Choose an account for UK dividends.', $plan['problems']);
        self::assertTrue($plan['counters']['dividend']['needed']);
        self::assertFalse($plan['counters']['fee']['needed']);
    }

    public function testATypedAdjustmentIsMatchedAndLeftForYouToLink(): void
    {
        $this->run_($this->file([self::event('2026-05-01', 'deposit', '100'), self::event('2026-05-02', 'buy', '-30', '3')]));
        $fund = $this->em->getConnection()->fetchOne("SELECT id FROM account WHERE name = 'Example Fund'");
        $this->state->applyLedgerOperations([
            ['op' => 'createLine', 'accountId' => $fund, 'amount' => '0', 'cashValue' => '0.6', 'cashCurrency' => 'GBP', 'date' => '2026-05-09', 'description' => 'typed'],
        ]);
        $count = $this->lineCount();
        $plan = $this->run_($this->file([
            self::event('2026-05-01', 'deposit', '100'),
            self::event('2026-05-02', 'buy', '-30', '3'),
            self::adjustment('2026-05-10', '0.6'),
        ]));

        self::assertSame([], $plan['added']);
        self::assertCount(1, $plan['unlinked']);
        self::assertSame('0.6', $plan['unlinked'][0]['amount']);
        self::assertSame($count, $this->lineCount());
        self::assertSame('2026-05-10', $this->em->getConnection()->fetchOne("SELECT date FROM line WHERE description = 'typed'"));
    }

    public function testAnAdjustmentMovingCashOrWithoutACategoryIsRefused(): void
    {
        foreach ([['amount' => '1'], ['category' => 'bonus'], ['cost' => '0']] as $change) {
            $file = $this->file([self::event('2026-05-02', 'buy', '0', '3'), $change + self::adjustment('2026-05-10', '0.6')]);
            try {
                $this->import->preview($this->wrapper(), $file);
                self::fail('refused');
            } catch (\InvalidArgumentException) {
                self::assertTrue(true);
            }
        }
    }

    public function testAnIsaWrapperNeedsIsaIncomeAndTagsItsAccounts(): void
    {
        $this->state->upsertAccount('isa', ['name' => 'ISA', 'type' => 'investment-parent', 'isaKind' => 'stocks-shares-isa']);
        $file = $this->file([self::event('2026-05-05', 'dividend', '1')]);
        $plan = $this->import->preview($this->wrapper('isa'), $file);
        self::assertSame(['Choose an account for dividends and interest.'], $plan['problems']);

        $this->state->upsertAccount('isa-div', ['name' => 'ISA income', 'type' => 'isa-income', 'currency' => 'GBP']);
        $this->run_($file, [], 'isa');
        self::assertSame('stocks-shares-isa', $this->accounts()['Cash']['isaKind']);
    }

    public function testTransfersBetweenIsasAreLinkedWhicheverSideIsImportedSecond(): void
    {
        $this->state->upsertAccount('isa', ['name' => 'Stocks', 'type' => 'investment-parent', 'isaKind' => 'stocks-shares-isa']);
        $this->state->upsertAccount('cash-isa', ['name' => 'Cash ISA', 'type' => 'asset', 'currency' => 'GBP', 'isaKind' => 'cash-isa']);
        $this->state->upsertAccount('isa-int', ['name' => 'ISA interest', 'type' => 'isa-income', 'currency' => 'GBP']);
        $cashFile = $this->file([self::event('2026-05-01', 'deposit', '100'), self::event('2026-05-02', 'interest', '0.01'), self::event('2026-05-03', 'withdrawal', '-40')]);
        $cashFile['instruments'] = [];
        $stocksFile = $this->file([self::event('2026-05-03', 'deposit', '40')]);
        $stocksFile['instruments'] = [];

        self::assertSame([], $this->run_($cashFile, [], 'cash-isa')['transfers']);
        $plan = $this->run_($stocksFile, [], 'isa');
        self::assertSame(['Cash ISA'], array_column($plan['transfers'], 'accountName'));

        $accounts = $this->accounts();
        self::assertSame('60.01', $accounts['Cash ISA']['balance']);
        self::assertSame('-0.01', $accounts['ISA interest']['balance']);
        // Only the deposit from the bank is left unlinked.
        self::assertSame(1, $accounts['Cash ISA']['imbalancedLineCount']);
        self::assertArrayNotHasKey('imbalancedLineCount', $accounts['Cash']);
        self::assertSame([], $this->run_($cashFile, [], 'cash-isa')['added']);
        self::assertSame([], $this->run_($stocksFile, [], 'isa')['transfers']);
    }

    public function testASecurityFileNeedsAWrapperAndUsesItsTicker(): void
    {
        $file = $this->history();
        $file['instruments'][0]['ticker'] = 'exa';
        $this->run_($file);
        self::assertSame('EXA', $this->accounts()['Example Fund']['symbolTicker']);

        $this->state->upsertAccount('plain', ['name' => 'Plain', 'type' => 'asset', 'currency' => 'GBP']);
        $this->expectException(\InvalidArgumentException::class);
        $this->import->preview($this->wrapper('plain'), $file);
    }

    public function testAChangeSinceThePreviewIsRefused(): void
    {
        $plan = $this->import->preview($this->wrapper(), $this->history());
        $this->state->upsertAccount('cash', ['name' => 'Money', 'type' => 'asset', 'currency' => 'GBP', 'parentId' => 'wrapper']);

        $this->expectException(StalePlanException::class);
        $this->import->apply($this->wrapper(), $this->history(), [], $plan['hash']);
    }

    public function testAnInconsistentFileIsRefused(): void
    {
        $file = $this->history();
        $file['closing']['cash'] = '1';

        $this->expectException(\InvalidArgumentException::class);
        $this->import->preview($this->wrapper(), $file);
    }
}
