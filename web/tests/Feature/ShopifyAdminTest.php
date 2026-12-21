<?php

namespace Tests\Feature;

use App\Exceptions\Shopify\ShopifyBusy;
use App\Exceptions\Shopify\ShopifyError;
use App\Exceptions\Shopify\ShopifyUnavailable;
use App\Exceptions\Shopify\ShopifyUnreachable;
use App\Lib\ShopifyAdmin;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Psr7\Request as PsrRequest;
use Illuminate\Foundation\Testing\TestCase;
use Illuminate\Http\Client\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Route;
use Shopify\Context;

/**
 * ShopifyAdmin sends every Admin API request as the store and turns each kind
 * of failure into one clear error. Shopify is faked with Http::fake.
 */
class ShopifyAdminTest extends TestCase
{
    private const SHOP = 'admin-test.myshopify.com';
    private const API = 'https://admin-test.myshopify.com/admin/api/2026-10/graphql.json';
    private const QUERY = '{ shop { name } }';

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
        DB::table('sessions')->insert(['session_id' => 'offline_'.self::SHOP, 'shop' => self::SHOP, 'state' => '',
            'is_online' => false, 'scope' => Context::$SCOPES->toString(), 'access_token' => 'token-1', 'expires_at' => now()->addHour()]);
    }

    private function shopify(): ShopifyAdmin
    {
        return new ShopifyAdmin(self::SHOP);
    }

    private function fakeShopify($response): void
    {
        Http::fake([self::API => $response]);
    }

    public function test_it_returns_the_data_of_the_answer()
    {
        $this->fakeShopify(Http::response(['data' => ['shop' => ['name' => 'Demo']]]));

        $this->assertSame(['shop' => ['name' => 'Demo']], $this->shopify()->query(self::QUERY));
    }

    public function test_it_sends_the_query_as_the_store_to_the_pinned_api_version()
    {
        $this->fakeShopify(Http::response(['data' => []]));

        $this->shopify()->query('query ($id: ID!) { customer(id: $id) { id } }', ['id' => 'gid://shopify/Customer/77']);

        Http::assertSent(function (Request $request) {
            $this->assertSame(self::API, $request->url());
            $this->assertSame('POST', $request->method());
            $this->assertSame(['token-1'], $request->header('X-Shopify-Access-Token'));
            $this->assertSame([
                'query' => 'query ($id: ID!) { customer(id: $id) { id } }',
                'variables' => ['id' => 'gid://shopify/Customer/77'],
            ], json_decode($request->body(), true));
            return true;
        });
    }

    public function test_no_variables_are_sent_as_an_empty_object()
    {
        $this->fakeShopify(Http::response(['data' => []]));

        $this->shopify()->query(self::QUERY);

        Http::assertSent(fn (Request $request) => str_contains($request->body(), '"variables":{}'));
    }

    public function test_user_errors_are_returned_for_the_caller_to_read()
    {
        $answer = ['draftOrderCreate' => ['draftOrder' => null, 'userErrors' => [['field' => ['lineItems'], 'message' => 'Out of stock']]]];
        $this->fakeShopify(Http::response(['data' => $answer]));

        $this->assertSame($answer, $this->shopify()->query('mutation { x }'));
    }

    public function test_no_answer_means_the_outcome_is_unknown()
    {
        $this->fakeShopify(fn () => throw new ConnectException('Connection timed out', new PsrRequest('POST', self::API)));

        $this->expectException(ShopifyUnreachable::class);
        $this->shopify()->query(self::QUERY);
    }

    public function test_a_shopify_server_error_means_the_outcome_is_unknown()
    {
        $this->fakeShopify(Http::response('Bad gateway', 502));

        $this->expectException(ShopifyUnreachable::class);
        $this->shopify()->query(self::QUERY);
    }

    public function test_an_answer_that_is_not_json_means_the_outcome_is_unknown()
    {
        $this->fakeShopify(Http::response('<html>Error</html>', 200));

        $this->expectException(ShopifyUnreachable::class);
        $this->shopify()->query(self::QUERY);
    }

    public function test_http_429_means_busy()
    {
        $this->fakeShopify(Http::response(['errors' => 'Too many requests'], 429));

        $this->expectException(ShopifyBusy::class);
        $this->shopify()->query(self::QUERY);
    }

    public function test_throttled_in_a_200_answer_means_busy()
    {
        $this->fakeShopify(Http::response(['errors' => [['message' => 'Throttled', 'extensions' => ['code' => 'THROTTLED']]]]));

        $this->expectException(ShopifyBusy::class);
        $this->shopify()->query(self::QUERY);
    }

    public function test_a_revoked_token_means_unavailable()
    {
        $this->fakeShopify(Http::response(['errors' => '[API] Invalid API key or access token'], 401));

        $this->expectException(ShopifyUnavailable::class);
        $this->shopify()->query(self::QUERY);
    }

    public function test_a_frozen_store_means_unavailable()
    {
        $this->fakeShopify(Http::response(['errors' => 'Unavailable Shop'], 402));

        $this->expectException(ShopifyUnavailable::class);
        $this->shopify()->query(self::QUERY);
    }

    public function test_a_wrong_query_is_our_bug()
    {
        $this->fakeShopify(Http::response(['errors' => [['message' => "Field 'nope' doesn't exist on type 'Shop'"]]]));

        try {
            $this->shopify()->query('{ shop { nope } }');
            $this->fail('Expected ShopifyError');
        } catch (ShopifyError $e) {
            $this->assertSame("Field 'nope' doesn't exist on type 'Shop'", $e->getMessage());
        }
    }

    public function test_without_a_token_shopify_is_not_called()
    {
        Http::fake();
        DB::table('sessions')->delete();

        try {
            $this->shopify()->query(self::QUERY);
            $this->fail('Expected ShopifyUnavailable');
        } catch (ShopifyUnavailable $e) {
            Http::assertNothingSent();
        }
    }

    public function test_an_expired_token_is_renewed_before_the_query()
    {
        DB::table('sessions')->update(['expires_at' => now()->subMinute(),
            'refresh_token' => encrypt('refresh-1'), 'refresh_expires_at' => now()->addMonth()]);
        Http::fake([
            'https://admin-test.myshopify.com/admin/oauth/access_token' => Http::response(['access_token' => 'token-2',
                'refresh_token' => 'refresh-2', 'expires_in' => 3600, 'refresh_token_expires_in' => 7776000]),
            self::API => Http::response(['data' => ['shop' => ['name' => 'Demo']]]),
        ]);

        $this->shopify()->query(self::QUERY);

        Http::assertSent(fn (Request $request) => $request->url() === self::API && $request->header('X-Shopify-Access-Token') === ['token-2']);
    }

    public function test_an_uncaught_error_gives_the_customer_a_short_message_and_logs_shopifys()
    {
        Route::get('/test-shopify-busy', fn () => $this->shopify()->query(self::QUERY));
        $this->fakeShopify(Http::response(['errors' => [['message' => 'Throttled', 'extensions' => ['code' => 'THROTTLED']]]]));
        Log::spy();

        $this->getJson('/test-shopify-busy')
            ->assertStatus(503)
            ->assertExactJson(['code' => 'busy', 'message' => 'The store is busy. Please try again in a moment.']);

        Log::shouldHaveReceived('warning')->once()->withArgs(fn ($message) => str_contains($message, 'ShopifyBusy'));
    }

    public function test_our_bug_is_logged_as_an_error_but_not_shown()
    {
        Route::get('/test-shopify-bug', fn () => $this->shopify()->query('{ shop { nope } }'));
        $this->fakeShopify(Http::response(['errors' => [['message' => "Field 'nope' doesn't exist"]]]));
        Log::spy();

        $response = $this->getJson('/test-shopify-bug');

        $response->assertStatus(500)->assertExactJson(['code' => 'error', 'message' => 'Something went wrong. Please try again.']);
        Log::shouldHaveReceived('error')->once()->withArgs(fn ($message) => str_contains($message, "Field 'nope'"));
    }
}
