<?php

namespace App\Exceptions\Shopify;

/**
 * Shopify refused because the store's API budget is used up for now
 * (HTTP 429 or THROTTLED). Nothing was done; trying again shortly is safe.
 */
class ShopifyBusy extends ShopifyException
{
    public const STATUS = 503;
    public const CODE = 'busy';
    public const MESSAGE = 'The store is busy. Please try again in a moment.';
}
