<?php

namespace Tests\Feature;

use Firebase\JWT\JWT;
use Illuminate\Foundation\Testing\TestCase;
use Illuminate\Support\Facades\DB;
use Shopify\Auth\Scopes;
use Shopify\Context;

/**
 * An in-memory database with a signed-in staff member of a shop that has
 * granted the app's scopes. Shopify itself is faked per test with Http::fake.
 */
abstract class ShopifyTestCase extends TestCase
{
    protected const SHOP = 'orders-test.myshopify.com';
    protected const SCOPES = 'write_products,read_inventory,read_customers,write_orders,write_draft_orders,write_payment_terms';

    public function createApplication()
    {
        $app = require __DIR__.'/../../bootstrap/app.php';
        $app->make(\Illuminate\Contracts\Console\Kernel::class)->bootstrap();
        return $app;
    }

    protected function setUp(): void
    {
        parent::setUp();
        config(['database.default' => 'sqlite', 'database.connections.sqlite.database' => ':memory:']);
        DB::purge('sqlite');
        $this->artisan('migrate')->assertExitCode(0);
        Context::$SCOPES = new Scopes(self::SCOPES);
        Context::$API_SECRET_KEY = str_repeat('x', 32);
        DB::table('sessions')->insert(['session_id' => 'offline_'.self::SHOP, 'shop' => self::SHOP,
            'state' => '', 'is_online' => false, 'scope' => self::SCOPES, 'access_token' => 'mock',
            'expires_at' => now()->addHour()]);
        $dest = 'https://'.self::SHOP;
        $this->withToken(JWT::encode(['sub' => '10', 'aud' => Context::$API_KEY, 'dest' => $dest,
            'iss' => $dest.'/admin', 'exp' => time() + 60], Context::$API_SECRET_KEY, 'HS256'));
    }
}
