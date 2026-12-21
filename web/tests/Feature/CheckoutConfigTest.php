<?php

namespace Tests\Feature;

use App\Lib\Checkout\CheckoutStore;
use Illuminate\Http\Client\Request;
use Illuminate\Support\Facades\Http;
use Tests\Feature\Support\FakeShopify;

/**
 * GET /apps/cod/config: what the checkout page needs before showing the form.
 * Shopify is faked: one answer for the store, one for the customer.
 */
class CheckoutConfigTest extends ProxyTestCase
{
    private array $store;
    private ?array $customer;
    private bool $customerFails = false;
    private int $storeBusyTimes = 0;

    protected function setUp(): void
    {
        parent::setUp();
        $this->store = [
            'shop' => ['currencyCode' => 'EGP', 'shipsToCountries' => ['CA', 'EG'], 'billingAddress' => ['countryCodeV2' => 'EG']],
            'paymentTermsTemplates' => [
                ['id' => 'gid://shopify/PaymentTermsTemplate/1', 'paymentTermsType' => 'RECEIPT'],
                ['id' => 'gid://shopify/PaymentTermsTemplate/7', 'paymentTermsType' => 'FULFILLMENT'],
            ],
            'currentAppInstallation' => ['settings' => null],
        ];
        $this->customer = [
            'firstName' => 'Ahmed', 'lastName' => 'Ali',
            'defaultEmailAddress' => ['emailAddress' => 'ahmed@example.com'],
            'defaultPhoneNumber' => ['phoneNumber' => '+201001234567'],
            'defaultAddress' => ['id' => 'gid://shopify/MailingAddress/2'],
            'addresses' => [
                $this->address('gid://shopify/MailingAddress/1', 'Work'),
                $this->address('gid://shopify/MailingAddress/2', 'Home'),
            ],
        ];
        Http::fake([self::API => function (Request $request) {
            if (str_contains($request['query'], 'customer(')) {
                return $this->customerFails
                    ? Http::response(['errors' => [['message' => 'Throttled', 'extensions' => ['code' => 'THROTTLED']]]])
                    : Http::response(['data' => ['customer' => $this->customer]]);
            }
            if ($this->storeBusyTimes > 0) {
                $this->storeBusyTimes--;
                return Http::response(['errors' => [['message' => 'Throttled', 'extensions' => ['code' => 'THROTTLED']]]]);
            }
            return Http::response(['data' => $this->store]);
        }]);
    }

    private function address(string $id, string $company): array
    {
        return ['id' => $id, 'firstName' => 'Ahmed', 'lastName' => 'Ali', 'company' => $company, 'address1' => '12 Abbas El Akkad',
            'address2' => null, 'city' => 'Nasr City', 'provinceCode' => 'C', 'countryCodeV2' => 'EG', 'zip' => null, 'phone' => '+201001234567'];
    }

    private function withSettings(array $settings): void
    {
        $this->store['currentAppInstallation']['settings'] = ['jsonValue' => $settings];
    }

    private function config(array $params = [])
    {
        return $this->getJson($this->signedUrl('/api/proxy/config', $params));
    }

    private function storeCalls(): int
    {
        return Http::recorded(fn (Request $r) => !str_contains($r['query'], 'customer('))->count();
    }

    public function test_a_guest_gets_the_store_rules_and_default_settings()
    {
        $this->config()->assertOk()->assertExactJson([
            'available' => true,
            'reason' => null,
            'currency' => 'EGP',
            'countries' => ['CA', 'EG'],
            'homeCountry' => 'EG',
            'settings' => [
                'codLabel' => 'Cash on Delivery (COD)',
                'codNote' => 'Pay the courier when your order arrives.',
                'emailField' => 'optional',
                'address2Field' => 'optional',
                'companyField' => 'hidden',
                'showDiscountField' => true,
                'minTotal' => null,
                'maxTotal' => null,
                'maxQuantity' => 10,
            ],
            'customer' => null,
        ]);
        Http::assertNotSent(fn (Request $r) => str_contains($r['query'], 'customer('));
    }

    public function test_a_logged_in_customer_gets_their_details_and_saved_addresses()
    {
        $response = $this->config(['logged_in_customer_id' => '77'])->assertOk();

        $response->assertJsonPath('customer.firstName', 'Ahmed')
            ->assertJsonPath('customer.email', 'ahmed@example.com')
            ->assertJsonPath('customer.phone', '+201001234567')
            ->assertJsonPath('customer.addresses.0.company', 'Work')
            ->assertJsonPath('customer.addresses.0.default', false)
            ->assertJsonPath('customer.addresses.1.default', true)
            ->assertJsonPath('customer.addresses.1.countryCode', 'EG');
        Http::assertSent(fn (Request $r) => str_contains($r['query'], 'customer(')
            && json_decode($r->body(), true)['variables'] === ['id' => 'gid://shopify/Customer/77']);
    }

    public function test_the_customer_comes_only_from_shopifys_signed_id()
    {
        // A guest adding their own customer parameter still gets no customer.
        $this->getJson($this->signedUrl('/api/proxy/config').'&customer=77&logged_in_customer_id_2=77')
            ->assertJsonPath('customer', null);
    }

    public function test_a_deleted_customer_is_treated_as_a_guest()
    {
        $this->customer = null;

        $this->config(['logged_in_customer_id' => '77'])->assertOk()->assertJsonPath('customer', null);
    }

    public function test_if_the_customer_cannot_be_loaded_the_page_still_works()
    {
        $this->customerFails = true;

        $this->config(['logged_in_customer_id' => '77'])->assertOk()
            ->assertJsonPath('available', true)
            ->assertJsonPath('customer', null);
    }

    public function test_the_store_is_asked_once_then_remembered()
    {
        $this->config()->assertOk();
        $this->config()->assertOk();
        $this->config(['logged_in_customer_id' => '77'])->assertOk();

        $this->assertSame(1, $this->storeCalls());
    }

    public function test_the_customer_is_never_remembered()
    {
        $this->config(['logged_in_customer_id' => '77']);
        $this->customer['firstName'] = 'Mona';

        $this->config(['logged_in_customer_id' => '77'])->assertJsonPath('customer.firstName', 'Mona');
    }

    public function test_saved_settings_apply_straight_away_once_forgotten()
    {
        $this->config()->assertJsonPath('settings.codLabel', 'Cash on Delivery (COD)');
        $this->withSettings(['codLabel' => 'Pay at your door']);

        $this->config()->assertJsonPath('settings.codLabel', 'Cash on Delivery (COD)'); // still remembered
        CheckoutStore::forget(self::SHOP);
        $this->config()->assertJsonPath('settings.codLabel', 'Pay at your door');
    }

    public function test_the_merchants_settings_are_used()
    {
        $this->withSettings(['codLabel' => 'Pay at your door', 'emailField' => 'required', 'showDiscountField' => false,
            'minTotal' => 100, 'maxTotal' => '5000.50', 'maxQuantity' => 3]);

        $this->config()->assertJson(['settings' => ['codLabel' => 'Pay at your door', 'emailField' => 'required',
            'showDiscountField' => false, 'minTotal' => '100', 'maxTotal' => '5000.50', 'maxQuantity' => 3]]);
    }

    public function test_bad_or_unknown_settings_fall_back_to_defaults()
    {
        $this->withSettings(['codLabel' => '   ', 'emailField' => 'sometimes', 'showDiscountField' => 'yes',
            'minTotal' => -5, 'maxQuantity' => 0, 'hack' => '<script>', 'codNote' => str_repeat('x', 301)]);

        $settings = $this->config()->assertOk()->json('settings');

        $this->assertSame('Cash on Delivery (COD)', $settings['codLabel']);
        $this->assertSame('optional', $settings['emailField']);
        $this->assertTrue($settings['showDiscountField']);
        $this->assertNull($settings['minTotal']);
        $this->assertSame(10, $settings['maxQuantity']);
        $this->assertSame('Pay the courier when your order arrives.', $settings['codNote']);
        $this->assertArrayNotHasKey('hack', $settings);
    }

    public function test_a_minimum_above_the_maximum_is_ignored()
    {
        $this->withSettings(['minTotal' => 500, 'maxTotal' => 100]);

        $this->config()->assertJson(['settings' => ['minTotal' => null, 'maxTotal' => null]]);
    }

    public function test_the_merchant_can_narrow_the_countries()
    {
        $this->withSettings(['countries' => ['EG', 'FR', 'bad']]);

        $this->config()->assertJsonPath('countries', ['EG'])->assertJsonPath('available', true);
    }

    public function test_turned_off_by_the_merchant()
    {
        $this->withSettings(['enabled' => false]);

        $this->config(['logged_in_customer_id' => '77'])
            ->assertJson(['available' => false, 'reason' => 'disabled', 'customer' => null]);
    }

    public function test_unavailable_without_due_on_fulfillment_terms()
    {
        $this->store['paymentTermsTemplates'] = [['id' => 'gid://shopify/PaymentTermsTemplate/1', 'paymentTermsType' => 'RECEIPT']];

        $this->config()->assertJson(['available' => false, 'reason' => 'no_payment_terms']);
    }

    public function test_unavailable_when_the_store_ships_nowhere_the_merchant_chose()
    {
        $this->withSettings(['countries' => ['FR']]);

        $this->config()->assertJson(['available' => false, 'reason' => 'no_countries', 'countries' => []]);
    }

    public function test_the_payment_terms_id_stays_on_the_server()
    {
        $this->assertStringNotContainsString('PaymentTermsTemplate', $this->config()->getContent());
    }

    public function test_regions_for_a_country_the_store_ships_to()
    {
        (new FakeShopify(self::API))->install();

        $this->getJson($this->signedUrl('/api/proxy/regions/EG'))->assertOk()
            ->assertJsonPath('zones.1', ['code' => 'GZ', 'name' => 'Region GZ'])
            ->assertJsonPath('zoneLabel', 'Governorate')
            ->assertJsonPath('usesPostalCode', true);
        $this->getJson($this->signedUrl('/api/proxy/regions/FR'))->assertStatus(404);
    }

    public function test_regions_when_the_address_service_is_down()
    {
        $fake = (new FakeShopify(self::API))->install();
        $fake->atlasDown = true;

        $this->getJson($this->signedUrl('/api/proxy/regions/EG'))->assertStatus(502);
    }

    public function test_shopify_busy_answers_busy_and_nothing_is_remembered()
    {
        $this->storeBusyTimes = 1;

        $this->config()->assertStatus(503)->assertJson(['code' => 'busy']);
        $this->config()->assertOk()->assertJsonPath('currency', 'EGP');
    }
}
