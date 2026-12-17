<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Shopify\Context;
use Shopify\Utils;

class OrderAccess
{
    // App Bridge supplies a signed staff session. orderCreate requires the shop's offline token.
    public function handle(Request $request, Closure $next)
    {
        try {
            $claims = Utils::decodeSessionToken($request->bearerToken() ?? '');
        } catch (\Throwable $e) {
            return response()->json(['message' => 'Reopen the app in Shopify Admin.'], 401);
        }

        $dest = $claims['dest'] ?? '';
        if (!preg_match('#^https://([a-z0-9-]+\.myshopify\.com)$#D', $dest, $match)
            || ($claims['aud'] ?? '') !== Context::$API_KEY || empty($claims['sub'])
            || ($claims['iss'] ?? '') !== $dest.'/admin' || empty($claims['exp'])) {
            return response()->json(['message' => 'Invalid Shopify session.'], 401);
        }

        $shop = $match[1];
        $session = Utils::loadOfflineSession($shop);
        if (!$session || array_diff(['write_orders', 'write_draft_orders', 'write_payment_terms', 'read_customers', 'read_inventory'], explode(',', $session->getScope()))) {
            return response()->json([
                'message' => 'Approve the new order and payment terms permissions in Shopify.',
                'authorize' => '/api/auth?shop='.$shop,
            ], 403);
        }
        $request->attributes->set('shopifySession', $session);
        $request->attributes->set('staffId', (string) $claims['sub']);
        return $next($request)->header('Cache-Control', 'private, no-store');
    }
}
