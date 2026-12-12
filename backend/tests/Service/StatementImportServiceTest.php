<?php

namespace App\Tests\Service;

use App\Entity\Account;
use App\Entity\Currency;
use App\Service\LedgerStateService;
use App\Service\StalePlanException;
use App\Service\StatementImportService;
use Doctrine\ORM\EntityManagerInterface;
use Symfony\Bundle\FrameworkBundle\Test\KernelTestCase;

class StatementImportServiceTest extends KernelTestCase
{
    private EntityManagerInterface $em;
    private LedgerStateService $state;
    private StatementImportService $import;

    protected function setUp(): void
    {
        self::bootKernel();
        $c = static::getContainer();
        $this->em = $c->get(EntityManagerInterface::class);
        $this->state = $c->get(LedgerStateService::class);
        $this->import = $c->get(StatementImportService::class);
        $conn = $this->em->getConnection();
        foreach (['line_tag', 'line', 'transactions'] as $t) {
            $conn->executeStatement("DELETE FROM $t");
        }
        $conn->executeStatement('DELETE FROM account WHERE parent_id IS NOT NULL');
        $conn->executeStatement('DELETE FROM account');
        foreach (['GBP', 'EUR'] as $code) {
            if (!$this->em->getRepository(Currency::class)->find($code)) {
                $this->em->persist((new Currency())->setCode($code)->setScale(2));
            }
        }
        $this->em->flush();
        $this->state->upsertAccount('cash', ['name' => 'Cash', 'type' => 'asset', 'currency' => 'GBP', 'openingBalance' => '100']);
        $this->state->upsertAccount('other', ['name' => 'Other', 'type' => 'asset', 'currency' => 'GBP']);
    }

    private function account(): Account
    {
        return $this->em->getRepository(Account::class)->find('cash');
    }

    private function type(string $date, string $amount, string $description = 'typed', array $extra = []): void
    {
        $this->state->applyLedgerOperations([['op' => 'createLine', 'accountId' => 'cash', 'amount' => $amount, 'date' => $date, 'description' => $description, ...$extra]]);
    }

    /** @param list<array{0: string, 1: string}> $rows date and amount */
    private function statement(string $from, string $to, string $opening, array $rows): array
    {
        $closing = $opening;
        foreach ($rows as [, $amount]) {
            $closing = \App\Money\Decimal::add($closing, $amount);
        }

        return [
            'version' => 1, 'currency' => 'GBP', 'accountType' => 'asset',
            'period' => ['from' => $from, 'to' => $to],
            'openingBalance' => $opening, 'closingBalance' => $closing,
            'rows' => array_map(static fn ($r, $i) => ['date' => $r[0], 'amount' => $r[1], 'description' => "bank $i"], $rows, array_keys($rows)),
        ];
    }

    private function run_(array $file): array
    {
        $plan = $this->import->preview($this->account(), $file);
        $this->import->apply($this->account(), $file, $plan['hash']);

        return $plan;
    }

    /** @return list<array{0: string, 1: string, 2: string}> date, amount, description, in ledger order */
    private function ledger(): array
    {
        $this->em->clear();
        $lines = array_merge(...array_column($this->state->accountLedger('cash'), 'lines') ?: [[]]);
        $lines = array_filter($lines, static fn ($l) => 'cash' === $l['accountId']);
        usort($lines, static fn ($a, $b) => [$a['date'], $a['order'] ?? 0, $a['id']] <=> [$b['date'], $b['order'] ?? 0, $b['id']]);

        return array_map(static fn ($l) => [$l['date'], $l['amount'], $l['description']], $lines);
    }

    public function testAddsRowsAndASecondImportAddsNothing(): void
    {
        $file = $this->statement('2026-05-01', '2026-05-02', '100', [['2026-05-01', '-3.5'], ['2026-05-01', '-3.5'], ['2026-05-02', '10']]);
        self::assertCount(3, $this->run_($file)['added']);

        $again = $this->run_($file);
        self::assertSame([], $again['added']);
        self::assertCount(3, $again['matched']);
        self::assertSame(['bank 0', 'bank 1', 'bank 2'], array_column($this->ledger(), 2));
    }

    public function testTypedLineKeepsItsDescriptionAndTakesTheBankDate(): void
    {
        $this->type('2026-05-02', '-3.5', 'coffee with A');
        $plan = $this->run_($this->statement('2026-05-01', '2026-05-09', '100', [['2026-05-05', '-3.5'], ['2026-05-06', '-3.5']]));

        self::assertCount(1, $plan['matched']);
        self::assertCount(1, $plan['added']);
        self::assertSame([['2026-05-05', '-3.5', 'coffee with A'], ['2026-05-06', '-3.5', 'bank 1']], $this->ledger());
    }

    public function testLastMonthsIdenticalPaymentIsNotTaken(): void
    {
        $this->run_($this->statement('2026-05-01', '2026-05-30', '100', [['2026-05-30', '-3.5']]));
        $plan = $this->run_($this->statement('2026-06-01', '2026-06-30', '96.5', [['2026-06-01', '-3.5']]));

        self::assertSame([], $plan['matched']);
        self::assertSame(['2026-05-30', '2026-06-01'], array_column($this->ledger(), 0));
    }

    public function testLineTypedBeforeThePeriodIsMatchedWhenTheBalanceSaysSo(): void
    {
        $this->type('2026-05-30', '-3.5', 'last month');
        $this->type('2026-05-31', '-3.5', 'typed early');
        $plan = $this->run_($this->statement('2026-06-01', '2026-06-30', '96.5', [['2026-06-01', '-3.5']]));

        self::assertSame([], $plan['added']);
        self::assertSame([['2026-05-30', '-3.5', 'last month'], ['2026-06-01', '-3.5', 'typed early']], $this->ledger());
    }

    public function testLinkedTransferTypedInEarlyIsNotDuplicated(): void
    {
        $this->state->applyLedgerOperations([
            ['op' => 'createLine', 'tempId' => 'a', 'accountId' => 'cash', 'amount' => '-20', 'date' => '2026-05-02', 'description' => 'to savings'],
            ['op' => 'createLine', 'tempId' => 'b', 'accountId' => 'other', 'amount' => '20', 'date' => '2026-05-02', 'description' => 'from cash'],
            ['op' => 'linkLines', 'lineIds' => ['a', 'b']],
        ]);
        $this->run_($this->statement('2026-05-01', '2026-05-09', '100', [['2026-05-04', '-20']]));

        self::assertSame([['2026-05-04', '-20', 'to savings']], $this->ledger());
        $records = $this->state->accountLedger('cash');
        self::assertCount(2, $records[0]['lines']);
    }

    public function testPendingLineIsFlaggedAndOrderFollowsTheStatement(): void
    {
        $this->type('2026-05-02', '-9', 'pending');
        $this->type('2026-05-02', '-2', 'typed second');
        $plan = $this->run_($this->statement('2026-05-02', '2026-05-02', '100', [['2026-05-02', '-1'], ['2026-05-02', '-2']]));

        self::assertSame(['pending'], array_column($plan['flagged'], 'description'));
        self::assertSame('-9', $plan['flaggedTotal']);
        self::assertSame(['bank 0', 'typed second', 'pending'], array_column($this->ledger(), 2));
    }

    public function testWrongOpeningBalanceBlocks(): void
    {
        $file = $this->statement('2026-05-01', '2026-05-02', '90', [['2026-05-01', '-1']]);
        self::assertCount(1, $this->import->preview($this->account(), $file)['problems']);

        $this->expectException(\InvalidArgumentException::class);
        $this->run_($file);
    }

    public function testStalePlanIsRefused(): void
    {
        $file = $this->statement('2026-05-01', '2026-05-02', '100', [['2026-05-01', '-1']]);
        $hash = $this->import->preview($this->account(), $file)['hash'];
        $this->type('2026-05-01', '-1');

        $this->expectException(StalePlanException::class);
        $this->import->apply($this->account(), $file, $hash);
    }

    public function testExchangeTagIsAddedToATypedLine(): void
    {
        $this->type('2026-05-01', '-10');
        $file = $this->statement('2026-05-01', '2026-05-01', '100', [['2026-05-01', '-10']]);
        $file['rows'][0] += ['exchangeAmount' => '-11.5', 'exchangeCurrency' => 'EUR'];
        $this->run_($file);

        $this->em->clear();
        self::assertSame('-11.5', $this->state->accountLedger('cash')[0]['lines'][0]['exchangeAmount']);
    }

    public function testRefusesAPeriodOutsideTheTaxYear(): void
    {
        $this->type('2026-05-01', '-1');
        $this->expectExceptionMessageMatches('/tax year/');
        $this->import->preview($this->account(), $this->statement('2027-05-01', '2027-05-02', '99', []));
    }

    public function testRefusesAFileThatDoesNotAddUpOrHasNumericAmounts(): void
    {
        $file = $this->statement('2026-05-01', '2026-05-02', '100', [['2026-05-01', '-1']]);
        foreach ([['closingBalance' => '50'], ['openingBalance' => 100]] as $broken) {
            try {
                $this->import->preview($this->account(), $broken + $file);
                self::fail('accepted '.json_encode($broken));
            } catch (\InvalidArgumentException) {
                $this->addToAssertionCount(1);
            }
        }
    }
}
