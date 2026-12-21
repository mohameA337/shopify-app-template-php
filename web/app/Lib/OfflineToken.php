<?php

namespace App\Lib;

use App\Models\Session;
use Illuminate\Support\Facades\Http;
use Shopify\Context;

class OfflineToken
{
    // Shopify PHP SDK 6 returns a non-expiring offline token on authorization.
    public static function renew(Session $row): void
    {
        if (!preg_match('/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/iD', $row->shop)) {
            throw new \InvalidArgumentException('Invalid Shopify domain.');
        }

        $type = 'urn:shopify:params:oauth:token-type:offline-access-token';
        $grant = $row->refresh_token ? [
            'grant_type' => 'refresh_token',
            'refresh_token' => decrypt($row->refresh_token),
        ] : [
            'grant_type' => 'urn:ietf:params:oauth:grant-type:token-exchange',
            'subject_token' => $row->access_token,
            'subject_token_type' => $type,
            'requested_token_type' => $type,
            'expiring' => 1,
        ];

        $response = Http::asForm()->withoutRedirecting()->timeout(20)
            ->post("https://{$row->shop}/admin/oauth/access_token", $grant + [
                'client_id' => Context::$API_KEY,
                'client_secret' => Context::$API_SECRET_KEY,
            ]);
        $data = $response->json();
        if (!$response->successful() || empty($data['access_token']) || empty($data['refresh_token'])
            || empty($data['expires_in']) || empty($data['refresh_token_expires_in'])) {
            throw new \RuntimeException('Shopify token exchange failed (HTTP '.$response->status().').');
        }

        $row->access_token = $data['access_token'];
        $row->expires_at = now()->addSeconds((int) $data['expires_in']);
        $row->refresh_token = encrypt($data['refresh_token']);
        $row->refresh_expires_at = now()->addSeconds((int) $data['refresh_token_expires_in']);
    }
}
