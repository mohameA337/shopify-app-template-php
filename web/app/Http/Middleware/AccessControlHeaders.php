<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Shopify\Context;

class AccessControlHeaders
{
    /**
     * Ensures that Access Control Headers are set for embedded apps.
     *
     * @param  \Illuminate\Http\Request  $request
     * @param  \Closure  $next
     * @return mixed
     */
    public function handle(Request $request, Closure $next)
    {
        /** @var Response $response */
        $response = $next($request);

        // Not for the storefront checkout (api/proxy/*): only pages on the store
        // itself may use it, never other websites.
        if (Context::$IS_EMBEDDED_APP && !$request->is('api/proxy/*')) {
            $response->headers->set("Access-Control-Allow-Origin", "*");
            $response->headers->set("Access-Control-Allow-Header", "Authorization");
            $response->headers->set("Access-Control-Expose-Headers", 'X-Shopify-API-Request-Failure-Reauthorize-Url');
        }

        return $response;
    }
}
