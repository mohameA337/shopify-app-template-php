<?php

namespace App\Exceptions\Shopify;

use Illuminate\Support\Facades\Log;

/**
 * Shopify rejected the request itself (top-level "errors": a wrong field, a
 * missing permission). Nothing was done. It's a bug on our side, so it's
 * logged as an error.
 */
class ShopifyError extends ShopifyException
{
    public function report(): void
    {
        Log::error('ShopifyError: '.$this->getMessage());
    }
}
