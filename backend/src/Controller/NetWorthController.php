<?php

namespace App\Controller;

use App\Service\LedgerStateService;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

class NetWorthController
{
    public function __construct(private readonly LedgerStateService $state)
    {
    }

    #[Route('/api/net-worth', methods: ['GET'])]
    public function series(Request $request): JsonResponse
    {
        // `exclude`: comma-separated account ids to leave out.
        $excluded = array_values(array_filter(explode(',', (string) $request->query->get('exclude', ''))));

        // `instantTransfers=1`: a transfer between own accounts moves on the date it leaves.
        $instant = '1' === $request->query->get('instantTransfers');

        return new JsonResponse($this->state->netWorthSeries($excluded, $instant));
    }
}
