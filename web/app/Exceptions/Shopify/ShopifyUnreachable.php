<?php

namespace App\Exceptions\Shopify;

/**
 * No clear answer from Shopify (connection lost, timeout, Shopify error 5xx).
 * Shopify may or may not have done what was asked: never treat it as "nothing
 * happened" after a write.
 */
class ShopifyUnreachable extends ShopifyException
{
    public const STATUS = 502;
    public const CODE = 'unreachable';
    public const MESSAGE = "We couldn't reach the store. Please try again.";
}
