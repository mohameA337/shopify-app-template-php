<?php

namespace App\Lib;

use App\Exceptions\Shopify\ShopifyBusy;
use App\Exceptions\Shopify\ShopifyError;
use App\Exceptions\Shopify\ShopifyUnavailable;
use App\Exceptions\Shopify\ShopifyUnreachable;
use Illuminate\Http\Client\ConnectionException;
use Illuminate\Support\Facades\Http;
use Shopify\Utils;

/**
 * The one place the server talks to Shopify's Admin GraphQL API, as the store
 * (its offline token). Returns the answer's `data`. Every failure becomes one
 * of four errors (see App\Exceptions\Shopify). userErrors are a normal answer
 * ("understood, but no"): the caller reads them.
 */
class ShopifyAdmin
{
    public const API_VERSION = '2026-10';
    private const TIMEOUT_SECONDS = 15;

    public function __construct(private string $shop)
    {
    }

    public function query(string $graphql, array $variables = []): array
    {
        // ① The store's token, renewed first if it's about to expire.
        $session = Utils::loadOfflineSession($this->shop);
        if (!$session) {
            throw new ShopifyUnavailable("No usable token for {$this->shop}.");
        }

        // ② Send. Values travel in `variables`, never inside the query text.
        // (object): an empty list must be {} in JSON, not [].
        try {
            $response = Http::withHeaders(['X-Shopify-Access-Token' => $session->getAccessToken()])
                ->timeout(self::TIMEOUT_SECONDS)
                ->post("https://{$this->shop}/admin/api/".self::API_VERSION.'/graphql.json', [
                    'query' => $graphql,
                    'variables' => (object) $variables,
                ]);
        } catch (ConnectionException $e) {
            throw new ShopifyUnreachable("No answer from {$this->shop}: {$e->getMessage()}");
        }

        // ③ Sort the answer.
        $body = $response->json();
        if ($response->status() === 429 || data_get($body, 'errors.0.extensions.code') === 'THROTTLED') {
            throw new ShopifyBusy("Throttled by {$this->shop}.");
        }
        if ($response->serverError() || !is_array($body)) {
            throw new ShopifyUnreachable("HTTP {$response->status()} from {$this->shop}.");
        }
        if ($response->clientError()) {
            throw new ShopifyUnavailable("HTTP {$response->status()} from {$this->shop}.");
        }
        if (!empty($body['errors'])) {
            throw new ShopifyError(collect($body['errors'])->pluck('message')->join(' '));
        }

        // ④ Success. May contain userErrors for the caller to read.
        return $body['data'] ?? [];
    }
}
