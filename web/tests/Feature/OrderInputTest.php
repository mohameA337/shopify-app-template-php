<?php

namespace Tests\Feature;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Support\Facades\Http;

class OrderInputTest extends ShopifyTestCase
{
    private const ID = 'gid://shopify/ProductVariant/123';

    private function order(array $changes = [], array $addressChanges = []): array
    {
        $order = array_replace([
            'submission' => 'a18f2434-650b-4d7e-996d-393f16a3107a', 'revision' => str_repeat('r', 64), 'source' => 'Phone',
            'items' => [['id' => self::ID, 'quantity' => 1]], 'shipping' => '5', 'discountType' => 'fixed', 'discount' => '0',
            'address' => ['firstName' => 'Mona', 'lastName' => 'Adel', 'address1' => '1 Road', 'city' => 'Cairo',
                'countryCode' => 'EG', 'phone' => '+201000000000'],
        ], $changes);
        $order['address'] = array_replace($order['address'], $addressChanges);
        return $order;
    }

    /** @dataProvider invalidOrders */
    public function test_invalid_order_details_are_refused_before_contacting_shopify(array $changes, array $address, string $field)
    {
        Http::fake();
        $this->postJson('/api/orders', $this->order($changes, $address))->assertStatus(422)->assertJsonValidationErrors($field);
        Http::assertNothingSent();
    }

    public function invalidOrders(): array
    {
        return [
            'local phone without country code' => [[], ['phone' => '01001234567'], 'address.phone'],
            'phone with letters' => [[], ['phone' => '+20abc'], 'address.phone'],
            'missing first name' => [[], ['firstName' => ''], 'address.firstName'],
            'missing last name' => [[], ['lastName' => null], 'address.lastName'],
            'missing street' => [[], ['address1' => ''], 'address.address1'],
            'missing city' => [[], ['city' => ''], 'address.city'],
            'city too long' => [[], ['city' => str_repeat('c', 101)], 'address.city'],
            'first name too long' => [[], ['firstName' => str_repeat('n', 81)], 'address.firstName'],
            'postal code too long' => [[], ['zip' => str_repeat('1', 21)], 'address.zip'],
            'three-letter country' => [[], ['countryCode' => 'EGY'], 'address.countryCode'],
            'unexpected address field' => [[], ['company' => 'Acme'], 'address'],
            'invalid email' => [['email' => 'mona@'], [], 'email'],
            'unknown source' => [['source' => 'Carrier pigeon'], [], 'source'],
            'note too long' => [['note' => str_repeat('n', 1001)], [], 'note'],
            'submission is not a UUID' => [['submission' => 'not-a-uuid'], [], 'submission'],
            'revision missing' => [['revision' => null], [], 'revision'],
            'no products' => [['items' => []], [], 'items'],
            'zero quantity' => [['items' => [['id' => self::ID, 'quantity' => 0]]], [], 'items.0.quantity'],
            'not a variant id' => [['items' => [['id' => 'gid://shopify/Product/1', 'quantity' => 1]]], [], 'items.0.id'],
            'negative shipping' => [['shipping' => '-5'], [], 'shipping'],
            'shipping with comma' => [['shipping' => '1,000'], [], 'shipping'],
            'percentage over 100' => [['discountType' => 'percent', 'discount' => '101'], [], 'discount'],
            'unknown discount type' => [['discountType' => 'free'], [], 'discountType'],
            'code with spaces' => [['discountCode' => 'TWO WORDS'], [], 'discountCode'],
            'code too long' => [['discountCode' => str_repeat('C', 256)], [], 'discountCode'],
            'not a customer id' => [['customerId' => '42'], [], 'customerId'],
        ];
    }

    public function test_customer_search_cleans_the_query_and_searches_phone_numbers_by_phone()
    {
        Http::fake(['*' => Http::response(['data' => ['customers' => ['nodes' => [['id' => 'gid://shopify/Customer/7', 'displayName' => 'Mona Adel']]]]])]);
        $this->postJson('/api/customers/search', ['query' => '+20 100 123'])->assertOk()->assertJsonPath('0.displayName', 'Mona Adel');
        $this->postJson('/api/customers/search', ['query' => 'Mona!! (Adel)'])->assertOk();
        Http::assertSent(fn ($req) => $req['variables']['query'] === 'phone:+20100123*');
        Http::assertSent(fn ($req) => $req['variables']['query'] === 'Mona Adel*');
    }

    public function test_customer_search_rejects_short_or_empty_queries()
    {
        Http::fake();
        $this->postJson('/api/customers/search', ['query' => 'a'])->assertStatus(422);
        $this->postJson('/api/customers/search', ['query' => str_repeat('a', 101)])->assertStatus(422);
        $this->postJson('/api/customers/search', ['query' => '!! ()'])->assertOk()->assertExactJson([]);
        Http::assertNothingSent();
    }

    /** @dataProvider shopifyFailures */
    public function test_shopify_being_busy_or_down_gives_a_clear_answer($body, int $shopifyStatus, int $status, string $message)
    {
        Http::fake(['*' => Http::response($body, $shopifyStatus)]);
        $response = $this->postJson('/api/orders/preview', $this->order())->assertStatus($status);
        $this->assertStringContainsString($message, $response->json('message'));
    }

    public function shopifyFailures(): array
    {
        return [
            'rate limited (429)' => [[], 429, 429, 'Shopify is busy'],
            'throttled in the response' => [['errors' => [['message' => 'Throttled', 'extensions' => ['code' => 'THROTTLED']]]], 200, 429, 'Shopify is busy'],
            'server error (500)' => [[], 500, 502, 'could not complete'],
            'GraphQL error' => [['errors' => [['message' => 'Field does not exist']]], 200, 502, 'could not complete'],
            'token rejected (401)' => [[], 401, 403, 'permissions'],
            'access denied' => [['errors' => [['message' => 'Denied', 'extensions' => ['code' => 'ACCESS_DENIED']]]], 200, 403, 'permissions'],
            'protected customer data' => [['errors' => [['message' => 'See shopify.dev/docs/apps/launch/protected-customer-data']]], 200, 403, 'protected customer data'],
            'empty response' => ['not json', 200, 502, 'could not complete'],
        ];
    }

    public function test_shopify_unreachable_asks_to_try_again()
    {
        Http::fake(fn () => throw new ConnectionException('Connection timed out'));
        $this->postJson('/api/orders/preview', $this->order())->assertStatus(503)
            ->assertJsonPath('message', 'Could not reach Shopify. Try again shortly.');
    }
}
