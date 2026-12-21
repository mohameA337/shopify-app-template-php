<?php

declare(strict_types=1);

namespace App\Lib;

use Illuminate\Support\Facades\Cookie;
use Shopify\Auth\OAuth;
use Shopify\Auth\OAuthCookie;
use Shopify\Context;

class CookieHandler
{
    // The SDK gives the OAuth state cookie 60 seconds, which runs out while a
    // merchant reads the permission screen. The state is signed and checked
    // against Shopify's reply, so a 10 minute window keeps the same protection.
    private const STATE_COOKIE_MINUTES = 10;

    public static function saveShopifyCookie(OAuthCookie $cookie)
    {
        $minutes = $cookie->getExpire() ? ceil(($cookie->getExpire() - time()) / 60) : null;
        if (in_array($cookie->getName(), [OAuth::STATE_COOKIE_NAME, OAuth::STATE_SIG_COOKIE_NAME], true)) {
            $minutes = self::STATE_COOKIE_MINUTES;
        }

        Cookie::queue(
            $cookie->getName(),
            $cookie->getValue(),
            $minutes,
            '/',
            parse_url(Context::$HOST_SCHEME . "://" . Context::$HOST_NAME, PHP_URL_HOST),
            $cookie->isSecure(),
            $cookie->isHttpOnly(),
            false,
            'Lax'
        );

        return true;
    }
}
