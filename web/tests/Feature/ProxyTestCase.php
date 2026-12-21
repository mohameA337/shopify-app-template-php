<?php

namespace Tests\Feature;

use Illuminate\Foundation\Testing\TestCase;
use Illuminate\Support\Facades\DB;
use Shopify\Context;

/**
 * Base for tests of the storefront checkout: a fresh database with the app
 * installed for one store, no shared cache, and requests signed the way
 * Shopify's app proxy signs them.
 */
abstract class ProxyTestCase extends TestCase
{
    protected const SHOP = 'proxy-test.myshopify.com';
    public const SHOP_FOR_STAFF = self::SHOP;
    protected const API = 'https://proxy-test.myshopify.com/admin/api/2026-10/graphql.json';

    public function createApplication()
    {
        $app = require __DIR__.'/../../bootstrap/app.php';
        $app->make(\Illuminate\Contracts\Console\Kernel::class)->bootstrap();
        return $app;
    }

    protected function setUp(): void
    {
        parent::setUp();
        config(['database.default' => 'sqlite', 'database.connections.sqlite.database' => ':memory:', 'cache.default' => 'array']);
        DB::purge('sqlite');
        $this->artisan('migrate')->assertExitCode(0);
        Context::$API_SECRET_KEY = str_repeat('x', 32);
        DB::table('sessions')->insert(['session_id' => 'offline_'.static::SHOP, 'shop' => static::SHOP, 'state' => '',
            'is_online' => false, 'scope' => Context::$SCOPES->toString(), 'access_token' => 'token', 'expires_at' => now()->addHour()]);
    }

    // The parameters Shopify adds, signed the way Shopify signs them.
    protected function signed(array $params = []): array
    {
        $params += ['shop' => static::SHOP, 'logged_in_customer_id' => '', 'path_prefix' => '/apps/cod', 'timestamp' => (string) time()];
        $parts = [];
        foreach ($params as $key => $value) {
            $parts[] = "$key=$value";
        }
        sort($parts, SORT_STRING);
        return $params + ['signature' => hash_hmac('sha256', implode('', $parts), Context::$API_SECRET_KEY)];
    }

    // A URL with exactly these parameters (already signed, or tampered with).
    protected function url(string $path, array $params): string
    {
        return $path.'?'.http_build_query($params);
    }

    // A URL as Shopify would forward it.
    protected function signedUrl(string $path, array $params = []): string
    {
        return $this->url($path, $this->signed($params));
    }
}
