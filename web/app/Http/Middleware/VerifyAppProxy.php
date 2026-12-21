<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Shopify\Context;
use Shopify\Utils;

/**
 * Lets a request through only if Shopify's app proxy sent it, recently, for a
 * store that has the app installed. Then puts the trusted values on the
 * request for the controller: shop, customerId, pathPrefix and clientIp.
 */
class VerifyAppProxy
{
    private const MAX_AGE_SECONDS = 300;

    public function handle(Request $request, Closure $next)
    {
        // A. The parameters exactly as Shopify sent them.
        $params = $this->rawQuery($request);
        $signature = $params['signature'][0] ?? '';
        unset($params['signature']);

        // B. Signature: proves Shopify sent it and nothing was changed.
        if (!hash_equals($this->sign($params), $signature)) {
            abort(401, 'Invalid signature.');
        }

        // Each parameter once. Shopify signs repeated keys together ("1,2"), so
        // a visitor adding their own ?logged_in_customer_id=… or ?shop=… could
        // otherwise get it signed along with Shopify's.
        foreach ($params as $values) {
            if (count($values) > 1) {
                abort(401, 'Repeated parameter.');
            }
        }
        $customerId = $params['logged_in_customer_id'][0] ?? '';
        if ($customerId !== '' && !ctype_digit($customerId)) {
            abort(401, 'Invalid customer.');
        }

        // Orders and quotes come only from our checkout page, which sends JSON.
        // A plain HTML form on another website can't send JSON, so it can't
        // place orders through a visitor's browser.
        if ($request->isMethod('POST') && !$request->isJson()) {
            abort(415, 'JSON expected.');
        }

        // C. Age: blocks an old request sent again (replay).
        $timestamp = (int) ($params['timestamp'][0] ?? 0);
        if (abs(time() - $timestamp) > self::MAX_AGE_SECONDS) {
            abort(401, 'Request expired.');
        }

        // D. The store must have the app installed (an offline token we can use;
        // it's renewed here if it's about to expire).
        $shop = Utils::sanitizeShopDomain($params['shop'][0] ?? '');
        if (!$shop || !Utils::loadOfflineSession($shop)) {
            abort(404);
        }

        // E. Trusted values for the controller. path_prefix is printed into the
        // Liquid page, so only plain path characters are accepted.
        $prefix = $params['path_prefix'][0] ?? '';
        $request->attributes->add([
            'shop' => $shop,
            'customerId' => $customerId ?: null,
            'pathPrefix' => preg_match('#^/[a-z0-9/_-]+$#i', $prefix) ? $prefix : '/apps/cod',
            'clientIp' => $this->clientIp($request),
        ]);

        return $next($request);
    }

    // "a=1&b=x%20y&a=2" → ['a' => ['1', '2'], 'b' => ['x y']]
    // Read from the raw query string: TrimStrings and ConvertEmptyStringsToNull
    // change $request->query() before we get here.
    private function rawQuery(Request $request): array
    {
        $params = [];
        foreach (explode('&', (string) $request->server('QUERY_STRING')) as $pair) {
            if ($pair === '') {
                continue;
            }
            [$key, $value] = array_pad(explode('=', $pair, 2), 2, '');
            $params[urldecode($key)][] = urldecode($value);
        }
        return $params;
    }

    // Shopify's recipe: "key=value" (repeated keys joined with ","), sorted,
    // joined with nothing, HMAC-SHA256 with the app's secret.
    private function sign(array $params): string
    {
        $parts = [];
        foreach ($params as $key => $values) {
            $parts[] = $key.'='.implode(',', $values);
        }
        sort($parts, SORT_STRING);
        return hash_hmac('sha256', implode('', $parts), Context::$API_SECRET_KEY);
    }

    // The customer's IP: the first entry of X-Forwarded-For. Shopify replaces
    // any X-Forwarded-For the browser sends (checked on the dev store), so it
    // can't be faked; later entries are servers on the way (Shopify, tunnels).
    // $request->ip() would be the server that connected to us, not the customer.
    private function clientIp(Request $request): string
    {
        $forwarded = array_map('trim', explode(',', (string) $request->header('X-Forwarded-For')));
        return $forwarded[0] ?: (string) $request->ip();
    }
}
