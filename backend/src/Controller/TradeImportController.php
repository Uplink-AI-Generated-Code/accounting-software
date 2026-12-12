<?php

namespace App\Controller;

use App\Entity\Account;
use App\Service\StalePlanException;
use App\Service\TradeImportService;
use Doctrine\ORM\EntityManagerInterface;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/api/accounts/{id}/trades')]
class TradeImportController
{
    public function __construct(
        private readonly EntityManagerInterface $em,
        private readonly TradeImportService $import,
    ) {
    }

    /** Body: {"file": the trade file, "options": {...}}. Writes nothing. */
    #[Route('/preview', methods: ['POST'])]
    public function preview(string $id, Request $request): JsonResponse
    {
        return $this->handle($id, $request, fn (Account $wrapper, array $body) => $this->import->preview($wrapper, $body['file'], $body['options']));
    }

    /** Body: as for preview, plus the "hash" that preview returned. */
    #[Route('', methods: ['POST'])]
    public function apply(string $id, Request $request): JsonResponse
    {
        return $this->handle($id, $request, function (Account $wrapper, array $body) {
            if (!\is_string($body['hash'] ?? null)) {
                throw new \InvalidArgumentException('Expected a "hash" from the preview.');
            }
            $this->import->apply($wrapper, $body['file'], $body['options'], $body['hash']);

            return ['ok' => true];
        });
    }

    private function handle(string $id, Request $request, \Closure $action): JsonResponse
    {
        $wrapper = $this->em->getRepository(Account::class)->find($id);
        if (!$wrapper) {
            return new JsonResponse(['error' => 'Unknown account.'], 404);
        }
        $body = json_decode($request->getContent(), true);
        if (!\is_array($body) || !\is_array($body['file'] ?? null)) {
            return new JsonResponse(['error' => 'Expected {"file": {...}}.'], 400);
        }
        $body['options'] = \is_array($body['options'] ?? null) ? $body['options'] : [];

        try {
            return new JsonResponse($action($wrapper, $body));
        } catch (StalePlanException $e) {
            return new JsonResponse(['error' => $e->getMessage()], 409);
        } catch (\InvalidArgumentException $e) {
            return new JsonResponse(['error' => $e->getMessage()], 400);
        }
    }
}
