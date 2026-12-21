<?php

namespace App\Exceptions\Shopify;

/**
 * The store can't be used now and retrying won't help: no usable token, the
 * token was revoked, or the store is frozen, locked or gone (HTTP 4xx).
 * Nothing was done. The checkout page sends the customer to Shopify's checkout.
 */
class ShopifyUnavailable extends ShopifyException
{
    public const STATUS = 503;
    public const CODE = 'unavailable';
    public const MESSAGE = "This checkout isn't available right now.";
}
