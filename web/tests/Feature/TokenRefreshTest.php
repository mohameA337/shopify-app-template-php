<?php

namespace Tests\Feature;

use App\Lib\DbSessionStorage;
use App\Lib\OfflineToken;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Shopify\Auth\Session;

class TokenRefreshTest extends ShopifyTestCase
{
    private const TOKEN_URL = 'https://orders-test.myshopify.com/admin/oauth/access_token';

    private function expire(array $changes = []): void
    {
        DB::table('sessions')->update(array_replace([
            'expires_at' => now()->subMinute(), 'refresh_token' => encrypt('refresh-1'),
            'refresh_expires_at' => now()->addMonth(),
        ], $changes));
    }

    private function tokens(): array
    {
        return ['access_token' => 'new-token', 'refresh_token' => 'refresh-2', 'expires_in' => 3600,
            'refresh_token_expires_in' => 7776000, 'scope' => self::SCOPES];
    }

    private function customers(): array
    {
        return ['data' => ['customers' => ['nodes' => []]]];
    }

    private function search()
    {
        return $this->postJson('/api/customers/search', ['query' => 'mona']);
    }

    public function test_an_expired_token_is_renewed_before_calling_shopify()
    {
        $this->expire();
        Http::fake([self::TOKEN_URL => Http::response($this->tokens()), '*' => Http::response($this->customers())]);
        $this->search()->assertOk();

        Http::assertSent(fn ($req) => $req->url() === self::TOKEN_URL
            && $req['grant_type'] === 'refresh_token' && $req['refresh_token'] === 'refresh-1');
        Http::assertSent(fn ($req) => str_contains($req->url(), 'graphql.json')
            && $req->header('X-Shopify-Access-Token') === ['new-token']);
        $row = DB::table('sessions')->first();
        $this->assertSame('new-token', $row->access_token);
        $this->assertSame('refresh-2', decrypt($row->refresh_token));
        $this->assertTrue(now()->addMinutes(55)->lt($row->expires_at));
    }

    public function test_a_valid_token_is_used_as_is()
    {
        Http::fake(['*' => Http::response($this->customers())]);
        $this->search()->assertOk();
        Http::assertSentCount(1);
        Http::assertNotSent(fn ($req) => $req->url() === self::TOKEN_URL);
    }

    public function test_an_expired_refresh_token_asks_the_merchant_to_sign_in_again()
    {
        $this->expire(['refresh_expires_at' => now()->subDay()]);
        Http::fake();
        $this->search()->assertForbidden()->assertJsonPath('authorize', '/api/auth?shop='.self::SHOP);
        Http::assertNothingSent();
    }

    /** @dataProvider refusedRenewals */
    public function test_a_refused_renewal_asks_to_sign_in_again_instead_of_failing($body, int $status)
    {
        $this->expire();
        Http::fake([self::TOKEN_URL => Http::response($body, $status), '*' => Http::response($this->customers())]);
        $this->search()->assertForbidden()->assertJsonPath('authorize', '/api/auth?shop='.self::SHOP);
        Http::assertNotSent(fn ($req) => str_contains($req->url(), 'graphql.json'));
        $this->assertSame('mock', DB::table('sessions')->value('access_token'), 'the old token is left untouched');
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
        Http::fake([self::TOKEN_URL => Http::response($this->tokens())]);
        $session = new Session('offline_'.self::SHOP, self::SHOP, false, 'state');
        $session->setAccessToken('legacy-token');
        $session->setScope(self::SCOPES);

        $this->assertTrue((new DbSessionStorage())->storeSession($session));

        Http::assertSent(fn ($req) => $req['grant_type'] === 'urn:ietf:params:oauth:grant-type:token-exchange'
            && $req['subject_token'] === 'legacy-token' && (string) $req['expiring'] === '1');
        $this->assertSame('new-token', DB::table('sessions')->value('access_token'));
        $this->assertSame('new-token', $session->getAccessToken());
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
