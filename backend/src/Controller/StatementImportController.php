<?php

namespace App\Controller;

use App\Entity\Account;
use App\Service\StalePlanException;
use App\Service\StatementImportService;
use Doctrine\ORM\EntityManagerInterface;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/api/accounts/{id}/import')]
class StatementImportController
{
    public function __construct(
        private readonly EntityManagerInterface $em,
        private readonly StatementImportService $import,
    ) {
    }

    /** Body: the extractor's file. Writes nothing. */
    #[Route('/preview', methods: ['POST'])]
    public function preview(string $id, Request $request): JsonResponse
    {
        return $this->handle($id, $request, fn (Account $account, array $body) => $this->import->preview($account, $body));
    }

    /** Body: {"file": the extractor's file, "hash": from its preview}. */
    #[Route('', methods: ['POST'])]
    public function apply(string $id, Request $request): JsonResponse
    {
        return $this->handle($id, $request, function (Account $account, array $body) {
            if (!\is_array($body['file'] ?? null) || !\is_string($body['hash'] ?? null)) {
                throw new \InvalidArgumentException('Expected {"file": {...}, "hash": "..."}.');
            }
            $this->import->apply($account, $body['file'], $body['hash']);

            return ['ok' => true];
        });
    }

    private function handle(string $id, Request $request, \Closure $action): JsonResponse
    {
        $account = $this->em->getRepository(Account::class)->find($id);
        if (!$account) {
            return new JsonResponse(['error' => 'Unknown account.'], 404);
        }
        $body = json_decode($request->getContent(), true);
        if (!\is_array($body)) {
            return new JsonResponse(['error' => 'The file is not valid JSON.'], 400);
        }

        try {
            return new JsonResponse($action($account, $body));
        } catch (StalePlanException $e) {
            return new JsonResponse(['error' => $e->getMessage()], 409);
        } catch (\InvalidArgumentException $e) {
            return new JsonResponse(['error' => $e->getMessage()], 400);
        }
    }
}
