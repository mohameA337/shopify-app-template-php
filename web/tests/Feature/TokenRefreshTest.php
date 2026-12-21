<?php

namespace Tests\Feature;

use App\Lib\DbSessionStorage;
use App\Lib\OfflineToken;
use Illuminate\Foundation\Testing\TestCase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Shopify\Auth\Session;
use Shopify\Context;

/**
 * The app's offline token for a shop expires; DbSessionStorage renews it
 * with Shopify before handing it out.
 */
class TokenRefreshTest extends TestCase
{
    private const SHOP = 'orders-test.myshopify.com';
    private const SESSION = 'offline_orders-test.myshopify.com';
    private const TOKEN_URL = 'https://orders-test.myshopify.com/admin/oauth/access_token';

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
        Context::$API_SECRET_KEY = str_repeat('x', 32);
        DB::table('sessions')->insert(['session_id' => self::SESSION, 'shop' => self::SHOP, 'state' => '',
            'is_online' => false, 'scope' => 'write_orders', 'access_token' => 'old-token', 'expires_at' => now()->addHour()]);
    }

    private function expire(array $changes = []): void
    {
        DB::table('sessions')->update(array_replace([
            'expires_at' => now()->subMinute(), 'refresh_token' => encrypt('refresh-1'), 'refresh_expires_at' => now()->addMonth(),
        ], $changes));
    }

    private function newTokens(): array
    {
        return ['access_token' => 'new-token', 'refresh_token' => 'refresh-2', 'expires_in' => 3600, 'refresh_token_expires_in' => 7776000];
    }

    private function load(): ?Session
    {
        return (new DbSessionStorage())->loadSession(self::SESSION);
    }

    public function test_an_expired_token_is_renewed_and_saved()
    {
        $this->expire();
        Http::fake([self::TOKEN_URL => Http::response($this->newTokens())]);

        $this->assertSame('new-token', $this->load()->getAccessToken());
        Http::assertSent(fn ($req) => $req['grant_type'] === 'refresh_token' && $req['refresh_token'] === 'refresh-1');
        $row = DB::table('sessions')->first();
        $this->assertSame('new-token', $row->access_token);
        $this->assertSame('refresh-2', decrypt($row->refresh_token));
    }

    public function test_a_valid_token_is_used_as_is()
    {
        Http::fake();
        $this->assertSame('old-token', $this->load()->getAccessToken());
        Http::assertNothingSent();
    }

    public function test_an_expired_refresh_token_means_signing_in_again()
    {
        $this->expire(['refresh_expires_at' => now()->subDay()]);
        Http::fake();
        $this->assertNull($this->load());
        Http::assertNothingSent();
    }

    /** @dataProvider refusedRenewals */
    public function test_a_refused_renewal_means_signing_in_again_instead_of_crashing($body, int $status)
    {
        $this->expire();
        Http::fake([self::TOKEN_URL => Http::response($body, $status)]);
        $this->assertNull($this->load());
        $this->assertSame('old-token', DB::table('sessions')->value('access_token'), 'the stored token is left untouched');
    }

    public function refusedRenewals(): array
    {
        return [
            'refresh token revoked' => [['error' => 'invalid_grant'], 400],
            'Shopify error' => [[], 500],
            'answer without a refresh token' => [['access_token' => 'x', 'expires_in' => 3600], 200],
        ];
    }

    public function test_a_non_expiring_token_is_exchanged_for_an_expiring_one_when_saved()
    {
        Http::fake([self::TOKEN_URL => Http::response($this->newTokens())]);
        $session = new Session(self::SESSION, self::SHOP, false, 'state');
        $session->setAccessToken('legacy-token');

        $this->assertTrue((new DbSessionStorage())->storeSession($session));
        Http::assertSent(fn ($req) => $req['grant_type'] === 'urn:ietf:params:oauth:grant-type:token-exchange'
            && $req['subject_token'] === 'legacy-token');
        $this->assertSame('new-token', DB::table('sessions')->value('access_token'));
    }

    public function test_tokens_are_never_sent_to_a_domain_that_is_not_a_shop()
    {
        Http::fake();
        $row = \App\Models\Session::first();
        foreach (['evil.example.com', 'shop.myshopify.com.evil.com', 'shop.myshopify.com/path'] as $shop) {
            $row->shop = $shop;
            try {
                OfflineToken::renew($row);
                $this->fail("Renewal was attempted for $shop");
            } catch (\InvalidArgumentException $e) {
                $this->assertSame('Invalid Shopify domain.', $e->getMessage());
            }
        }
        Http::assertNothingSent();
    }
}
