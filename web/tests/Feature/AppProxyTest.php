<?php

namespace Tests\Feature;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Route;
use Shopify\Context;

/**
 * Storefront requests come through Shopify's app proxy. VerifyAppProxy lets
 * them in only with Shopify's signature, recently, for an installed store.
 */
class AppProxyTest extends ProxyTestCase
{
    protected function setUp(): void
    {
        parent::setUp();
        // Shows what the middleware hands to controllers.
        Route::middleware('shopify.proxy')->get('/api/proxy/test-echo', fn (Request $r) => $r->attributes->all());
    }

    public function test_the_checkout_page_is_liquid_for_shopify_to_render()
    {
        $response = $this->get($this->url('/api/proxy/checkout', $this->signed()));

        $response->assertOk();
        $this->assertStringStartsWith('application/liquid', $response->headers->get('Content-Type'));
        $this->assertStringStartsWith('<div id="cod-checkout" data-base="/apps/cod">', $response->getContent());
        $this->assertStringContainsString('<a href="/checkout">Continue to checkout</a>', $response->getContent());
    }

    public function test_a_request_without_a_signature_is_refused()
    {
        $params = $this->signed();
        unset($params['signature']);

        $this->getJson($this->url('/api/proxy/checkout', $params))->assertStatus(401);
    }

    public function test_a_wrong_signature_is_refused()
    {
        $params = $this->signed();
        $params['signature'] = substr_replace($params['signature'], $params['signature'][0] === 'a' ? 'b' : 'a', 0, 1);

        $this->getJson($this->url('/api/proxy/checkout', $params))->assertStatus(401);
    }

    public function test_changing_the_customer_after_signing_is_refused()
    {
        $params = $this->signed(['logged_in_customer_id' => '77']);
        $params['logged_in_customer_id'] = '78';

        $this->getJson($this->url('/api/proxy/checkout', $params))->assertStatus(401);
    }

    public function test_a_signature_made_with_another_secret_is_refused()
    {
        $params = $this->signed();
        Context::$API_SECRET_KEY = str_repeat('y', 32);

        $this->getJson($this->url('/api/proxy/checkout', $params))->assertStatus(401);
    }

    public function test_an_old_request_is_refused()
    {
        $params = $this->signed(['timestamp' => (string) (time() - 600)]);

        $this->getJson($this->url('/api/proxy/checkout', $params))->assertStatus(401);
    }

    public function test_a_store_without_the_app_installed_is_refused()
    {
        DB::table('sessions')->delete();

        $this->getJson($this->url('/api/proxy/checkout', $this->signed()))->assertStatus(404);
    }

    public function test_a_store_that_has_not_approved_the_current_scopes_is_refused()
    {
        // The SDK only accepts a session whose scopes match the app's scopes.
        DB::table('sessions')->update(['scope' => 'read_products']);

        $this->getJson($this->url('/api/proxy/checkout', $this->signed()))->assertStatus(404);
    }

    public function test_a_parameter_sent_twice_is_refused_even_when_signed()
    {
        // A visitor adds ?logged_in_customer_id=999; Shopify adds its own and signs both ("999,").
        $query = 'logged_in_customer_id=999&logged_in_customer_id=&path_prefix=%2Fapps%2Fcod&shop='.self::SHOP.'&timestamp='.time();
        $signature = hash_hmac('sha256', 'logged_in_customer_id=999,path_prefix=/apps/codshop='.self::SHOP.'timestamp='.time(), Context::$API_SECRET_KEY);

        $this->getJson("/api/proxy/test-echo?{$query}&signature={$signature}")->assertStatus(401);
    }

    public function test_a_customer_id_that_is_not_a_number_is_refused()
    {
        $this->getJson($this->url('/api/proxy/test-echo', $this->signed(['logged_in_customer_id' => '7 OR 1'])))->assertStatus(401);
    }

    public function test_a_post_that_is_not_json_is_refused()
    {
        // e.g. a hidden HTML form on another website posting through a visitor's browser
        $this->post($this->url('/api/proxy/orders', $this->signed()), ['lines' => [['variantId' => 1, 'quantity' => 1]]])->assertStatus(415);
    }

    public function test_the_storefront_routes_allow_no_other_website()
    {
        $this->call('OPTIONS', $this->url('/api/proxy/orders', $this->signed()), [], [], [], [
            'HTTP_ORIGIN' => 'https://evil.example', 'HTTP_ACCESS_CONTROL_REQUEST_METHOD' => 'POST',
        ])->assertHeaderMissing('Access-Control-Allow-Origin');
    }

    public function test_a_guest_has_no_customer_id()
    {
        $this->getJson($this->url('/api/proxy/test-echo', $this->signed()))
            ->assertOk()
            ->assertJson(['shop' => self::SHOP, 'customerId' => null, 'pathPrefix' => '/apps/cod']);
    }

    public function test_a_logged_in_customer_id_is_passed_on()
    {
        $this->getJson($this->url('/api/proxy/test-echo', $this->signed(['logged_in_customer_id' => '77'])))
            ->assertOk()
            ->assertJson(['customerId' => '77']);
    }

    public function test_values_are_checked_as_sent_before_laravel_trims_them()
    {
        // TrimStrings would turn " x " into "x" and break the signature.
        $params = $this->signed(['extra' => ' spaced value ']);

        $this->getJson($this->url('/api/proxy/test-echo', $params))->assertOk();
    }

    public function test_parameters_shopify_may_add_later_are_signed_too()
    {
        $params = $this->signed(['new_param' => 'abc']);
        $params['new_param'] = 'abd';

        $this->getJson($this->url('/api/proxy/test-echo', $params))->assertStatus(401);
    }

    public function test_a_renamed_proxy_path_is_used()
    {
        $this->get($this->url('/api/proxy/checkout', $this->signed(['path_prefix' => '/apps/checkout'])))
            ->assertOk()
            ->assertSee('data-base="/apps/checkout"', false);
    }

    public function test_an_unsafe_path_prefix_is_not_printed()
    {
        $response = $this->get($this->url('/api/proxy/checkout', $this->signed(['path_prefix' => '/apps/{{ shop.name }}'])));

        $response->assertOk();
        $this->assertStringNotContainsString('{{', $response->getContent());
        $response->assertSee('data-base="/apps/cod"', false);
    }

    public function test_the_customer_ip_comes_from_x_forwarded_for()
    {
        $this->getJson($this->url('/api/proxy/test-echo', $this->signed()), ['X-Forwarded-For' => '41.33.1.2'])
            ->assertJson(['clientIp' => '41.33.1.2']);
    }

    public function test_customers_do_not_share_the_api_limit_of_60_a_minute()
    {
        for ($i = 0; $i < 65; $i++) {
            $this->get($this->url('/api/proxy/checkout', $this->signed()))->assertOk();
        }
    }
}
