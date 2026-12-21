<?php

namespace Tests\Feature;

use Closure;
use Illuminate\Http\Request;
use Shopify\Auth\Session;
use Tests\Feature\Support\FakeShopify;

/**
 * GET/PUT /api/checkout-settings: the admin's settings page. Saving stores the
 * settings in Shopify and the storefront checkout uses them straight away.
 */
class CheckoutSettingsTest extends ProxyTestCase
{
    private FakeShopify $shopify;

    protected function setUp(): void
    {
        parent::setUp();
        $this->shopify = (new FakeShopify(self::API))->install();
        // Stand-in for the staff login check (it needs a real Shopify admin session).
        // The HTTP kernel registers the real one when it starts, so start it first.
        $this->app->make(\Illuminate\Contracts\Http\Kernel::class);
        $this->app['router']->aliasMiddleware('shopify.auth', StaffOfTestShop::class);
    }

    private function settings(array $override = []): array
    {
        return array_replace([
            'enabled' => true, 'codLabel' => 'Pay at your door', 'codNote' => 'Cash or card to the courier.',
            'emailField' => 'required', 'address2Field' => 'hidden', 'companyField' => 'optional',
            'showDiscountField' => false, 'minTotal' => '100', 'maxTotal' => '5000', 'maxQuantity' => 5, 'countries' => ['EG'],
        ], $override);
    }

    public function test_the_page_gets_the_current_settings_and_the_stores_countries()
    {
        $this->getJson('/api/checkout-settings')->assertOk()
            ->assertJsonPath('settings.codLabel', 'Cash on Delivery (COD)')
            ->assertJsonPath('settings.enabled', true)
            ->assertJsonPath('shipsToCountries', ['CA', 'EG'])
            ->assertJsonPath('currency', 'EGP')
            ->assertJsonPath('unavailableReason', null);
    }

    public function test_saving_stores_the_settings_in_shopify()
    {
        $this->putJson('/api/checkout-settings', $this->settings())->assertOk()
            ->assertJsonPath('settings.codLabel', 'Pay at your door')
            ->assertJsonPath('settings.maxQuantity', 5);

        $saved = $this->shopify->inputs['metafieldsSet']['metafields'][0];
        $this->assertSame(['gid://shopify/AppInstallation/1', '$app', 'checkout', 'json'],
            [$saved['ownerId'], $saved['namespace'], $saved['key'], $saved['type']]);
        $this->assertSame('required', json_decode($saved['value'], true)['emailField']);
    }

    public function test_the_storefront_uses_saved_settings_straight_away()
    {
        $this->getJson($this->signedUrl('/api/proxy/config'))->assertJsonPath('settings.codLabel', 'Cash on Delivery (COD)');

        $this->putJson('/api/checkout-settings', $this->settings())->assertOk();

        $this->getJson($this->signedUrl('/api/proxy/config'))
            ->assertJsonPath('settings.codLabel', 'Pay at your door')
            ->assertJsonPath('countries', ['EG']);
    }

    public function test_invalid_settings_are_refused_with_field_errors()
    {
        $this->putJson('/api/checkout-settings', $this->settings(['codLabel' => '', 'emailField' => 'sometimes',
            'minTotal' => '500', 'maxTotal' => '100', 'maxQuantity' => 0, 'countries' => ['egypt']]))
            ->assertStatus(422)
            ->assertJsonValidationErrors(['codLabel', 'emailField', 'maxTotal', 'maxQuantity', 'countries.0']);
        $this->assertSame(0, $this->shopify->count('metafieldsSet'));
    }

    public function test_turning_the_checkout_off_is_shown_to_the_page()
    {
        $this->putJson('/api/checkout-settings', $this->settings(['enabled' => false]))->assertOk()
            ->assertJsonPath('unavailableReason', 'disabled');

        $this->getJson($this->signedUrl('/api/proxy/config'))->assertJsonPath('available', false);
    }

    public function test_the_merchant_can_remove_the_payment_note()
    {
        $this->putJson('/api/checkout-settings', $this->settings(['codNote' => '']))->assertOk()->assertJsonPath('settings.codNote', '');

        $this->getJson($this->signedUrl('/api/proxy/config'))->assertJsonPath('settings.codNote', '');
    }

    public function test_a_chosen_country_the_store_no_longer_ships_to_is_not_shown()
    {
        $this->shopify->store['currentAppInstallation']['settings'] = ['jsonValue' => ['countries' => ['FR', 'EG']]];

        $this->getJson('/api/checkout-settings')->assertJsonPath('settings.countries', ['EG']);
    }

    public function test_shopify_refusing_to_save()
    {
        $this->shopify->metafieldUserErrors = [['field' => ['value'], 'message' => 'Value is too long']];

        $this->putJson('/api/checkout-settings', $this->settings())->assertStatus(422)->assertJson(['message' => 'Value is too long']);
    }
}

// Lets the request in as staff of the test store, like EnsureShopifySession does.
class StaffOfTestShop
{
    public function handle(Request $request, Closure $next)
    {
        $request->attributes->set('shopifySession', new Session('offline_'.ProxyTestCase::SHOP_FOR_STAFF, ProxyTestCase::SHOP_FOR_STAFF, false, ''));
        return $next($request);
    }
}
