<?php

namespace Tests\Feature;

use App\Http\Controllers\OrderController;
use Firebase\JWT\JWT;
use Illuminate\Foundation\Testing\TestCase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Schema;
use Shopify\Auth\Scopes;
use Shopify\Context;

class OrdersTest extends TestCase
{
    private const SHOP = 'orders-test.myshopify.com';
    private const ID = 'gid://shopify/ProductVariant/123';
    private const KEY = 'a18f2434-650b-4d7e-996d-393f16a3107a';
    private const SCOPES = 'write_products,read_inventory,read_customers,write_orders,write_draft_orders,write_payment_terms';
    private const DRAFT = 'gid://shopify/DraftOrder/77';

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
        Context::$API_SECRET_KEY = str_repeat("x", 32);
        DB::table('sessions')->insert(['session_id' => 'offline_'.self::SHOP, 'shop' => self::SHOP,
            'state' => '', 'is_online' => false, 'scope' => self::SCOPES, 'access_token' => 'mock',
            'expires_at' => now()->addHour()]);
        $dest = 'https://'.self::SHOP;
        $this->withToken(JWT::encode(['sub' => '10', 'aud' => Context::$API_KEY, 'dest' => $dest,
            'iss' => $dest.'/admin', 'exp' => time()+60], Context::$API_SECRET_KEY, 'HS256'));
    }

    private function input(): array
    {
        return ['submission' => self::KEY, 'source' => 'Phone', 'items' => [['id' => self::ID, 'quantity' => 2]],
            'address' => ['firstName' => 'Test', 'lastName' => 'Customer', 'address1' => '1 Road', 'city' => 'Cairo',
                'countryCode' => 'EG', 'phone' => '+201000000000'],
            'destination' => ['countryCode' => 'EG', 'address1' => '1 Road', 'city' => 'Cairo'],
            'shipping' => '5', 'discountType' => 'percent', 'discount' => '10'];
    }

    private function catalog(int $stock = 10): array
    {
        return ['data' => ['shop' => ['currencyCode' => 'EGP', 'taxesIncluded' => false],
            'nodes' => [['id' => self::ID, 'displayName' => 'Shirt', 'price' => '20.50', 'inventoryQuantity' => $stock,
                'inventoryPolicy' => 'DENY', 'inventoryItem' => ['tracked' => true], 'product' => ['status' => 'ACTIVE']]]]];
    }

    /** A draftOrderCalculate answer: 2 × 20.50, Shopify-applied discounts, shipping and tax. */
    private function calculated(array $overrides = []): array
    {
        $money = fn ($amount) => ['shopMoney' => ['amount' => $amount]];
        return ['data' => ['draftOrderCalculate' => ['userErrors' => [], 'calculatedDraftOrder' => array_replace([
            'currencyCode' => 'EGP', 'taxesIncluded' => false, 'discountCodes' => [], 'warnings' => [],
            'lineItems' => [['name' => 'Shirt', 'quantity' => 2, 'variant' => ['id' => self::ID],
                'originalUnitPriceSet' => $money('20.5'), 'originalTotalSet' => $money('41.0')]],
            'platformDiscounts' => [],
            'totalLineItemsPriceSet' => $money('41.0'),
            'totalDiscountsSet' => $money('4.1'),
            'totalShippingPriceSet' => $money('5.0'),
            'totalTaxSet' => $money('5.17'),
            'totalPriceSet' => $money('47.07'),
        ], $overrides)]]];
    }

    private function terms(): array
    {
        return ['data' => ['paymentTermsTemplates' => [
            ['id' => 'gid://shopify/PaymentTermsTemplate/1', 'paymentTermsType' => 'RECEIPT'],
            ['id' => 'gid://shopify/PaymentTermsTemplate/7', 'paymentTermsType' => 'FULFILLMENT'],
        ]]];
    }

    private function order(string $name = '#2'): array
    {
        return ['id' => 'gid://shopify/Order/2', 'name' => $name,
            'currentTotalPriceSet' => ['shopMoney' => ['amount' => '47.07', 'currencyCode' => 'EGP']]];
    }

    private function completed(string $name = '#2'): array
    {
        return ['data' => ['draftOrderComplete' => ['userErrors' => [],
            'draftOrder' => ['id' => self::DRAFT, 'status' => 'COMPLETED', 'order' => $this->order($name)]]]];
    }

    private function drafts(array $nodes = []): array
    {
        return ['data' => ['draftOrders' => ['nodes' => $nodes]]];
    }

    private function draft(?array $order = null, string $key = self::KEY): array
    {
        return ['id' => self::DRAFT, 'status' => $order ? 'COMPLETED' : 'OPEN', 'tags' => ['submission-'.$key], 'order' => $order];
    }

    private function draftCreated(): array
    {
        return ['data' => ['draftOrderCreate' => ['userErrors' => [], 'draftOrder' => ['id' => self::DRAFT]]]];
    }

    private function preview(array $input): string
    {
        return $this->postJson('/api/orders/preview', $input)->assertOk()->json('revision');
    }

    public function test_orders_are_not_stored_locally()
    {
        $this->assertFalse(Schema::hasTable('order_submissions'));
    }

    public function test_creation_uses_shopify_pricing_creates_an_unpaid_order_and_never_repeats_a_success()
    {
        Http::fakeSequence()->push($this->catalog())->push($this->calculated())
            ->push($this->drafts())->push($this->catalog())->push($this->calculated())->push($this->terms())
            ->push($this->draftCreated())->push($this->completed())
            ->push($this->drafts([$this->draft($this->order())]));
        $input = $this->input();
        $input['revision'] = $this->postJson('/api/orders/preview', $input)->assertOk()
            ->assertJsonPath('subtotal', '41.00')->assertJsonPath('discount', '4.10')
            ->assertJsonPath('tax', '5.17')->assertJsonPath('total', '47.07')->json('revision');
        for ($i = 0; $i < 2; $i++) {
            $this->postJson('/api/orders', $input)->assertOk()->assertJsonPath('name', '#2');
        }
        // The repeat only looked the submission up; it didn't create anything.
        Http::assertSentCount(9);
        Http::assertSent(fn ($req) => is_array($req['variables']) && isset($req['variables']['input']['paymentTerms'])
            && $req['variables']['input']['paymentTerms']['paymentTermsTemplateId'] === 'gid://shopify/PaymentTermsTemplate/7'
            && in_array('submission-'.self::KEY, $req['variables']['input']['tags'], true)
            && in_array(OrderController::APP_TAG, $req['variables']['input']['tags'], true)
            && $req['variables']['input']['appliedDiscount'] === ['title' => 'Custom discount', 'valueType' => 'PERCENTAGE', 'value' => 10.0]
            && $req['variables']['input']['shippingAddress']['address1'] === '1 Road');
        Http::assertSent(fn ($req) => is_array($req['variables']) && ($req['variables']['query'] ?? '') === "tag:'submission-".self::KEY."'");
        // Shopify rejects `"variables": []`; queries without variables must send an empty object.
        Http::assertSent(fn ($req) => str_contains($req['query'], 'PaymentTerms') && str_contains($req->body(), '"variables":{}'));
    }

    public function test_shopify_discount_codes_are_checked_and_combine_with_a_custom_amount()
    {
        $withCode = $this->calculated([
            'discountCodes' => ['RAMADAN10'],
            'platformDiscounts' => [['code' => 'RAMADAN10', 'title' => 'RAMADAN10', 'shortSummary' => '10% off',
                'automaticDiscount' => false, 'totalAmount' => ['amount' => '4.1']]],
            'totalDiscountsSet' => ['shopMoney' => ['amount' => '6.1']],
        ]);
        $refused = $this->calculated(['warnings' => [
            ['errorCode' => 'DISCOUNT_NOT_APPLICABLE', 'field' => 'discount_codes', 'message' => 'Discount code EXPIRED is no longer valid.'],
            ['errorCode' => 'DISCOUNT_NOT_APPLICABLE', 'field' => 'discount_codes', 'message' => 'Add 1 more item to use it.'],
            ['errorCode' => 'TAX_NOTICE', 'field' => 'tax_lines', 'message' => 'Unrelated tax notice.'],
        ]]);
        Http::fakeSequence()->push($this->catalog())->push($withCode)->push($this->catalog())->push($refused);
        $input = array_replace($this->input(), ['discountType' => 'fixed', 'discount' => '2', 'discountCode' => 'RAMADAN10']);
        $this->postJson('/api/orders/preview', $input)->assertOk()
            ->assertJsonPath('codes.0.code', 'RAMADAN10')->assertJsonPath('codes.0.amount', '4.10')
            ->assertJsonPath('discount', '2.00');
        Http::assertSent(fn ($req) => ($req['variables']['input']['discountCodes'] ?? null) === ['RAMADAN10']
            && $req['variables']['input']['appliedDiscount']['valueType'] === 'FIXED_AMOUNT'
            && $req['variables']['input']['acceptAutomaticDiscounts'] === false);
        $this->postJson('/api/orders/preview', array_replace($input, ['discountCode' => 'EXPIRED']))
            ->assertStatus(422)->assertJsonPath('errors.discountCode.0', 'Discount code EXPIRED is no longer valid. Add 1 more item to use it.');
        $this->postJson('/api/orders/preview', array_replace($input, ['discountCode' => 'TWO WORDS']))->assertStatus(422);
    }

    public function test_invalid_stock_price_and_duplicate_variants_cannot_create_orders()
    {
        Http::fakeSequence()->push($this->catalog(1))->push($this->drafts())->push($this->catalog())->push($this->calculated());
        $input = $this->input();
        $this->postJson('/api/orders/preview', $input)->assertStatus(422);
        $this->postJson('/api/orders', $input + ['revision' => str_repeat('x', 64)])->assertStatus(409)->assertJsonPath('quote.total', '47.07');
        $input['items'][] = $input['items'][0];
        $this->postJson('/api/orders/preview', $input)->assertStatus(422);
        Http::assertSentCount(4);
        Http::assertNotSent(fn ($req) => str_contains($req['query'], 'draftOrderCreate'));
    }

    public function test_fixed_custom_discount_cannot_exceed_the_subtotal()
    {
        Http::fakeSequence()->push($this->catalog())->push($this->calculated());
        $this->postJson('/api/orders/preview', array_replace($this->input(), ['discountType' => 'fixed', 'discount' => '42']))
            ->assertStatus(422)->assertJsonValidationErrors('discount');
    }

    public function test_an_ambiguous_submission_resumes_its_own_draft_instead_of_creating_another()
    {
        Http::fakeSequence()->push($this->catalog())->push($this->calculated())
            ->push($this->drafts())->push($this->catalog())->push($this->calculated())->push($this->terms())->push([], 503)
            ->push($this->drafts([$this->draft()]))->push($this->completed('#9'));
        $input = $this->input();
        $input['revision'] = $this->preview($input);
        $this->postJson('/api/orders', $input)->assertStatus(409)->assertJsonPath('uncertain', true);
        // Retrying the same submission finds the draft Shopify kept and finishes it.
        $this->postJson('/api/orders', $input)->assertOk()->assertJsonPath('name', '#9');
        Http::assertSentCount(9);
        $this->assertSame(1, collect(Http::recorded())->filter(fn ($pair) => str_contains($pair[0]['query'], 'draftOrderCreate'))->count());
    }

    public function test_shopify_refusing_to_complete_removes_the_draft()
    {
        Http::fakeSequence()->push($this->catalog())->push($this->calculated())
            ->push($this->drafts())->push($this->catalog())->push($this->calculated())->push($this->terms())->push($this->draftCreated())
            ->push(['data' => ['draftOrderComplete' => ['draftOrder' => null,
                'userErrors' => [['field' => null, 'message' => 'Shirt is out of stock.']]]]])
            ->push(['data' => ['draftOrderDelete' => ['deletedId' => self::DRAFT, 'userErrors' => []]]]);
        $input = $this->input();
        $input['revision'] = $this->preview($input);
        $this->postJson('/api/orders', $input)->assertStatus(422)->assertJsonPath('rejected', true)
            ->assertJsonPath('message', 'Shirt is out of stock.');
        Http::assertSent(fn ($req) => str_contains($req['query'], 'draftOrderDelete') && $req['variables']['id'] === self::DRAFT);
    }

    public function test_signed_staff_and_granted_scopes_are_required()
    {
        Http::fake();
        DB::table('sessions')->update(['scope' => 'write_products,read_inventory,read_customers,write_orders,write_draft_orders']);
        $this->getJson('/api/orders')->assertForbidden();
        $this->withToken('invalid')->getJson('/api/orders')->assertUnauthorized();
        Http::assertNothingSent();
    }

    public function test_search_filters_become_a_shopify_query_that_typed_text_cannot_escape()
    {
        $this->assertSame("tag:'laravel-template-dev'", OrderController::searchQuery([]));
        $this->assertSame("tag:'laravel-template-dev' mona or status x not tag:'source:In person' financial_status:partially_paid "
            ."fulfillment_status:unfulfilled -status:cancelled created_at:>='2026-12-16T00:00:00+02:00' "
            ."created_at:<'2026-12-17T00:00:00+02:00'", OrderController::searchQuery([
                'search' => "Mona OR status:'x' (-NOT)", 'source' => 'In person', 'payment' => 'PARTIALLY_PAID',
                'fulfillment' => 'UNFULFILLED', 'cancelled' => 'no',
                'from' => '2026-12-16', 'until' => '2026-12-16', 'tz' => 'Africa/Cairo',
            ]));
        $this->assertSame("tag:'laravel-template-dev' status:open", OrderController::searchQuery(['payment' => 'PAID'], true));
        $this->assertSame("tag:'laravel-template-dev'", OrderController::searchQuery(['search' => ' :() -- ']));
    }

    public function test_order_list_reads_this_apps_orders_from_shopify()
    {
        Http::fakeSequence()->push(['data' => ['orders' => [
            'pageInfo' => ['hasNextPage' => true, 'endCursor' => 'cursor-2'],
            'nodes' => [[
                'id' => 'gid://shopify/Order/1050', 'name' => '#1050', 'createdAt' => '2026-12-17T09:00:00Z', 'cancelledAt' => null,
                'tags' => [OrderController::APP_TAG, 'WhatsApp', 'source:WhatsApp', 'submission-'.self::KEY],
                'displayFinancialStatus' => 'PENDING', 'displayFulfillmentStatus' => 'UNFULFILLED',
                'customer' => null, 'shippingAddress' => ['name' => 'Mona Adel'],
                'currentTotalPriceSet' => ['shopMoney' => ['amount' => '135.00', 'currencyCode' => 'EGP']],
            ]],
        ]]]);
        $this->postJson('/api/orders/search', ['after' => 'cursor-1', 'payment' => 'PENDING'])->assertOk()
            ->assertJsonPath('next', 'cursor-2')->assertJsonPath('items.0.key', self::KEY)
            ->assertJsonPath('items.0.number', '1050')->assertJsonPath('items.0.source', 'WhatsApp')
            ->assertJsonPath('items.0.customer', 'Mona Adel')->assertJsonPath('items.0.payment', 'PENDING');
        Http::assertSent(fn ($req) => $req['variables']['after'] === 'cursor-1'
            && $req['variables']['query'] === "tag:'laravel-template-dev' financial_status:pending");
    }

    public function test_needs_review_lists_unfinished_drafts_from_shopify()
    {
        Http::fakeSequence()->push(['data' => ['draftOrders' => [
            'pageInfo' => ['hasNextPage' => false, 'endCursor' => null],
            'nodes' => [['id' => self::DRAFT, 'name' => '#D7', 'createdAt' => '2026-12-17T09:00:00Z',
                'tags' => [OrderController::APP_TAG, 'source:Phone', 'submission-'.self::KEY],
                'customer' => ['displayName' => 'Omar'], 'shippingAddress' => null,
                'totalPriceSet' => ['shopMoney' => ['amount' => '99.00', 'currencyCode' => 'EGP']]]],
        ]]]);
        $this->postJson('/api/orders/search', ['status' => 'unconfirmed'])->assertOk()
            ->assertJsonPath('items.0.key', self::KEY)->assertJsonPath('items.0.number', null)
            ->assertJsonPath('items.0.status', 'unknown')->assertJsonPath('items.0.source', 'Phone')
            ->assertJsonPath('next', null);
        Http::assertSent(fn ($req) => $req['variables']['query'] === "tag:'laravel-template-dev' status:open");
    }

    public function test_list_rejects_unknown_filters_without_calling_shopify()
    {
        Http::fake();
        $this->postJson('/api/orders/search', ['payment' => 'paid; drop'])->assertStatus(422);
        $this->postJson('/api/orders/search', ['source' => 'Carrier pigeon'])->assertStatus(422);
        $this->postJson('/api/orders/search', ['tz' => 'Mars/Olympus'])->assertStatus(422);
        Http::assertNothingSent();
    }

    public function test_check_status_finds_the_draft_by_its_exact_tag()
    {
        Http::fakeSequence()->push($this->drafts())->push($this->drafts([$this->draft(null, 'a18f2434-650b-4d7e-996d-000000000000')]))
            ->push($this->drafts([$this->draft()]))->push($this->completed('#5'))
            ->push($this->drafts([$this->draft($this->order('#5'))]));
        $path = '/api/orders/'.self::KEY.'/check';
        $this->postJson($path)->assertNotFound();
        $this->postJson($path)->assertNotFound();
        $this->postJson($path)->assertOk()->assertJsonPath('name', '#5');
        $this->postJson($path)->assertOk()->assertJsonPath('name', '#5');
        $this->assertSame(1, collect(Http::recorded())->filter(fn ($pair) => str_contains($pair[0]['query'], 'draftOrderComplete'))->count());
    }

    public function test_protected_data_denial_is_reported_as_unconfirmed()
    {
        Http::fakeSequence()->push($this->catalog())->push($this->calculated())
            ->push($this->drafts())->push($this->catalog())->push($this->calculated())->push($this->terms())
            ->push(['errors' => [['message' => 'Access denied. See https://shopify.dev/docs/apps/launch/protected-customer-data']]]);
        $input = $this->input();
        $input['revision'] = $this->preview($input);
        $this->postJson('/api/orders', $input)->assertStatus(409)->assertJsonPath('uncertain', true)
            ->assertSee('protected customer data');
    }
}
