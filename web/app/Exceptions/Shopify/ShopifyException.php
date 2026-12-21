<?php

namespace App\Exceptions\Shopify;

use Illuminate\Support\Facades\Log;

/**
 * Something went wrong while the server talked to Shopify (see ShopifyAdmin).
 * Each kind knows its own answer for the storefront (render). Shopify's own
 * message is only logged, never shown to customers.
 */
abstract class ShopifyException extends \RuntimeException
{
    public const STATUS = 500;
    public const CODE = 'error';
    public const MESSAGE = 'Something went wrong. Please try again.';

    // Laravel calls this when nothing caught the exception: one log line, no stack trace.
    public function report(): void
    {
        Log::warning(class_basename($this).': '.$this->getMessage());
    }

    public function render()
    {
        return response()->json(['code' => static::CODE, 'message' => static::MESSAGE], static::STATUS);
    }
}
