<?php

namespace App\Services;

use Illuminate\Support\Facades\Http;
use Shopify\Auth\Session;
use Shopify\Context;

class OrderApi
{
    public function __construct(private Session $session)
    {
    }

    public function shop(): string
    {
        return $this->session->getShop();
    }

    public function query(string $operation, array $variables): array
    {
        // A timed-out mutation may have succeeded. Never automatically retry it.
        try {
            $response = Http::withHeaders(['X-Shopify-Access-Token' => $this->session->getAccessToken()])
                ->withoutRedirecting()->withOptions(['connect_timeout' => 8])->timeout(25)
                ->post('https://'.$this->shop().'/admin/api/'.Context::$API_VERSION.'/graphql.json', [
                    'query' => file_get_contents(resource_path("graphql/$operation.graphql")),
                    // Shopify requires a JSON object here; an empty PHP array would encode as [].
                    'variables' => $variables ?: new \stdClass(),
                ]);
        } catch (\Illuminate\Http\Client\ConnectionException $e) {
            abort(503, 'Could not reach Shopify. Try again shortly.');
        }
        if (!$response->successful() || $response->json('errors') || !is_array($response->json('data'))) {
            foreach ((array) $response->json('errors') as $error) {
                if (str_contains($error['message'] ?? '', 'protected-customer-data')) {
                    abort(403, 'Shopify blocked access to protected customer data. Review the app’s data access in the Shopify Dev Dashboard.');
                }
            }
            $code = $response->json('errors.0.extensions.code');
            if ($response->status() === 429 || $code === 'THROTTLED') {
                abort(429, 'Shopify is busy. Wait a moment and try again.');
            }
            if (in_array($response->status(), [401, 403]) || $code === 'ACCESS_DENIED') {
                abort(403, 'Check Shopify permissions and protected customer data access for this app.');
            }
            abort(502, 'Shopify could not complete the request.');
        }
        return $response->json('data');
    }
}
