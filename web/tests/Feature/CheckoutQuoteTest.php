<?php

namespace Tests\Feature;

use Tests\Feature\Support\FakeShopify;

/**
 * POST /apps/cod/quote: the checkout's price from Shopify's own calculator,
 * plus anything the customer must fix. Nothing is saved.
 */
class CheckoutQuoteTest extends ProxyTestCase
{
    private FakeShopify $shopify;

    protected function setUp(): void
    {
        parent::setUp();
        $this->shopify = (new FakeShopify(self::API))->install();
    }

    private function body(array $override = []): array
    {
        return array_replace_recursive([
            'lines' => [['variantId' => 4455, 'quantity' => 1]],
            'address' => ['countryCode' => 'EG', 'provinceCode' => 'GZ', 'city' => '6th of October', 'zip' => '12573'],
        ], $override);
    }

    private function quote(array $body, array $params = [])
    {
        return $this->postJson($this->signedUrl('/api/proxy/quote', $params), $body);
    }

    public function test_the_price_and_shipping_options_come_from_shopify()
    {
        $this->quote($this->body())->assertOk()->assertExactJson([
            'currency' => 'EGP',
            'taxesIncluded' => false,
            'lines' => [['variantId' => 4455, 'name' => 'The Collection Snowboard: Liquid', 'quantity' => 1, 'unitPrice' => '749.95', 'total' => '749.95']],
            'discounts' => [],
            'shippingNeeded' => true,
            'shippingRates' => [
                ['handle' => 'rate-standard', 'title' => 'قياسي', 'price' => '118.00'],
                ['handle' => 'rate-fast', 'title' => 'fast', 'price' => '250.00'],
            ],
            'shippingRateHandle' => null,
            'subtotal' => '749.95',
            'shipping' => '0.00',
            'tax' => '0.00',
            'total' => '749.95',
            'problems' => [],
        ]);
    }

    public function test_the_chosen_shipping_is_added_to_the_total()
    {
        $this->quote($this->body(['shippingRateHandle' => 'rate-standard']))->assertOk()
            ->assertJson(['shippingRateHandle' => 'rate-standard', 'shipping' => '118.00', 'total' => '867.95']);
    }

    public function test_shopify_is_asked_without_prices_and_with_the_signed_customer()
    {
        $this->quote($this->body(['lines' => [['variantId' => 4455, 'quantity' => 2, 'properties' => ['Engraving' => 'Ali']]],
            'discountCode' => ' SUMMER ']), ['logged_in_customer_id' => '77']);

        $this->assertSame([
            'lineItems' => [['variantId' => 'gid://shopify/ProductVariant/4455', 'quantity' => 2,
                'customAttributes' => [['key' => 'Engraving', 'value' => 'Ali']]]],
            'acceptAutomaticDiscounts' => true,
            'discountCodes' => ['SUMMER'],
            'shippingAddress' => ['countryCode' => 'EG', 'provinceCode' => 'GZ', 'city' => '6th of October', 'zip' => '12573'],
            'purchasingEntity' => ['customerId' => 'gid://shopify/Customer/77'],
        ], $this->shopify->inputs['draftOrderCalculate']['input']);
    }

    public function test_a_customer_id_in_the_body_is_ignored()
    {
        $this->quote($this->body(['customerId' => '99']));

        $this->assertArrayNotHasKey('purchasingEntity', $this->shopify->inputs['draftOrderCalculate']['input']);
    }

    public function test_a_shipping_option_shopify_no_longer_offers_is_never_used()
    {
        // Shopify would silently use its first rate; we ask again without one.
        $this->quote($this->body(['shippingRateHandle' => 'stale-rate']))->assertOk()
            ->assertJson(['shippingRateHandle' => null, 'shipping' => '0.00', 'total' => '749.95']);
        $this->assertSame(2, $this->shopify->count('draftOrderCalculate'));
        $this->assertArrayNotHasKey('shippingLine', $this->shopify->inputs['draftOrderCalculate']['input']);
    }

    public function test_a_hidden_product_is_a_problem()
    {
        $this->shopify->calc = FakeShopify::calculated(['lineItems' => [['variant' => ['product' => ['publishedAt' => null]]]]]);

        $this->quote($this->body())->assertOk()->assertJsonPath('problems.lines', ["The Collection Snowboard: Liquid isn't available."]);
    }

    public function test_a_draft_product_is_a_problem()
    {
        $this->shopify->calc = FakeShopify::calculated(['lineItems' => [['variant' => ['product' => ['status' => 'DRAFT']]]]]);

        $this->quote($this->body())->assertJsonPath('problems.lines', ["The Collection Snowboard: Liquid isn't available."]);
    }

    public function test_a_gift_card_cannot_be_paid_on_delivery()
    {
        $this->shopify->calc = FakeShopify::calculated(['lineItems' => [['variant' => ['product' => ['isGiftCard' => true]]]]]);

        $this->quote($this->body())->assertJsonPath('problems.lines', ["Gift cards can't be paid on delivery."]);
    }

    public function test_not_enough_stock_when_the_merchant_stops_selling()
    {
        $this->shopify->calc = FakeShopify::calculated(['lineItems' => [['quantity' => 3, 'variant' => ['inventoryQuantity' => 2]]]]);

        $this->quote($this->body())->assertJsonPath('problems.lines', ['Only 2 left of The Collection Snowboard: Liquid.']);
    }

    public function test_out_of_stock_is_fine_when_the_merchant_continues_selling()
    {
        $this->shopify->calc = FakeShopify::calculated(['lineItems' => [['quantity' => 3, 'variant' => ['inventoryQuantity' => -5, 'inventoryPolicy' => 'CONTINUE']]]]);

        $this->quote($this->body())->assertJsonPath('problems', []);
    }

    public function test_the_maximum_quantity_counts_the_same_product_across_lines()
    {
        $line = FakeShopify::calculated()['lineItems'][0];
        $line['quantity'] = 6;
        $line['variant']['inventoryQuantity'] = 50;
        $this->shopify->calc['lineItems'] = [$line, $line];

        $this->quote($this->body(['lines' => [['variantId' => 4455, 'quantity' => 6, 'properties' => ['Engraving' => 'A']],
            ['variantId' => 4455, 'quantity' => 6, 'properties' => ['Engraving' => 'B']]]]))
            ->assertJsonPath('problems.lines', ['You can order up to 10 of The Collection Snowboard: Liquid.']);
    }

    public function test_stock_counts_the_same_product_across_lines()
    {
        $line = FakeShopify::calculated()['lineItems'][0];
        $line['quantity'] = 3;
        $line['variant']['inventoryQuantity'] = 5;
        $this->shopify->calc['lineItems'] = [$line, $line];

        $this->quote($this->body(['lines' => [['variantId' => 4455, 'quantity' => 3], ['variantId' => 4455, 'quantity' => 3]]]))
            ->assertJsonPath('problems.lines', ['Only 5 left of The Collection Snowboard: Liquid.']);
    }

    public function test_no_problems_is_an_empty_object()
    {
        $this->assertStringContainsString('"problems":{}', $this->quote($this->body())->getContent());
    }

    public function test_a_long_product_option_name_is_refused()
    {
        $this->quote($this->body(['lines' => [['variantId' => 4455, 'quantity' => 1, 'properties' => [str_repeat('x', 101) => 'v']]]]))
            ->assertStatus(422)->assertJsonValidationErrors(['lines.0.properties']);
    }

    public function test_more_than_the_merchants_maximum_quantity()
    {
        $this->shopify->calc = FakeShopify::calculated(['lineItems' => [['quantity' => 11, 'variant' => ['inventoryQuantity' => 50]]]]);

        $this->quote($this->body(['lines' => [['variantId' => 4455, 'quantity' => 11]]]))
            ->assertJsonPath('problems.lines', ['You can order up to 10 of The Collection Snowboard: Liquid.']);
    }

    public function test_a_discount_code_shopify_ignored_says_why()
    {
        $this->shopify->calc = FakeShopify::calculated(['warnings' => [['field' => 'discountCodes', 'message' => 'This code has expired.']]]);

        $this->quote($this->body(['discountCode' => 'OLD']))->assertJsonPath('problems.discountCode', 'This code has expired.');
    }

    public function test_an_applied_discount_code_is_listed()
    {
        $this->shopify->calc = FakeShopify::calculated(['discountCodes' => ['SUMMER'],
            'platformDiscounts' => [['code' => 'SUMMER', 'title' => 'Summer', 'automaticDiscount' => false, 'totalAmount' => ['amount' => '75.0']]]]);

        $this->quote($this->body(['discountCode' => 'summer']))
            ->assertJsonPath('problems', [])
            ->assertJsonPath('discounts', [['label' => 'SUMMER', 'automatic' => false, 'amount' => '75.00']]);
    }

    public function test_no_shipping_to_the_address()
    {
        $this->shopify->calc['availableShippingRates'] = [];

        $this->quote($this->body())->assertJsonPath('problems.shipping', "We don't ship to this address.");
    }

    public function test_no_address_yet_is_not_a_shipping_problem()
    {
        $this->shopify->calc['availableShippingRates'] = [];

        $this->quote(['lines' => [['variantId' => 4455, 'quantity' => 1]]])->assertJsonPath('problems', []);
    }

    public function test_the_merchants_minimum_total()
    {
        $this->shopify->store['currentAppInstallation']['settings'] = ['jsonValue' => ['minTotal' => 1000]];

        $this->quote($this->body())->assertJsonPath('problems.total', 'Orders must be at least 1000 EGP.');
    }

    public function test_a_product_shopify_reports_without_a_line_field_is_still_a_product_problem()
    {
        $this->shopify->calcUserErrors = [['field' => null, 'message' => 'Product with ID 1 is no longer available.']];

        $this->quote($this->body())->assertJsonPath('problems', ['lines' => ['A product in your cart is no longer available. Please update your cart.']]);
    }

    public function test_a_logged_in_customer_shopify_no_longer_has_is_priced_as_a_guest()
    {
        $this->shopify->onCall['draftOrderCalculate'] = function (FakeShopify $f) {
            $f->calcUserErrors = isset($f->inputs['draftOrderCalculate']['input']['purchasingEntity']) ? [['field' => null, 'message' => 'Customer not found']] : [];
        };

        $this->quote($this->body(), ['logged_in_customer_id' => '77'])->assertOk()->assertJsonPath('total', '749.95')->assertJsonPath('problems', []);
    }

    public function test_a_product_that_no_longer_exists()
    {
        $this->shopify->calcUserErrors = [['field' => ['lineItems', '0', 'variantId'], 'message' => 'Variant not found']];

        $this->quote($this->body())->assertOk()
            ->assertJsonPath('total', null)
            ->assertJsonPath('problems.lines', ['A product in your cart is no longer available. Please update your cart.']);
    }

    public function test_malformed_input_is_refused_before_shopify()
    {
        $this->quote(['lines' => [['variantId' => 'abc', 'quantity' => 0]]])
            ->assertStatus(422)
            ->assertJsonValidationErrors(['lines.0.variantId', 'lines.0.quantity']);
        $this->assertSame(0, $this->shopify->count('draftOrderCalculate'));
    }

    public function test_when_the_checkout_is_turned_off()
    {
        $this->shopify->store['currentAppInstallation']['settings'] = ['jsonValue' => ['enabled' => false]];

        $this->quote($this->body())->assertStatus(422)->assertJson(['code' => 'unavailable', 'reason' => 'disabled']);
    }

    public function test_shopify_busy()
    {
        $this->shopify->failNext['draftOrderCalculate'] = 'busy';

        $this->quote($this->body())->assertStatus(503)->assertJson(['code' => 'busy']);
    }
}
