<?php

namespace Tests\Feature;

use App\Lib\Checkout\CheckoutOrders;
use App\Models\CodSubmission;
use Illuminate\Support\Str;
use Tests\Feature\Support\FakeShopify;

/**
 * POST /apps/cod/orders and GET /apps/cod/orders/{ticket}: one order per
 * ticket, at the price the customer saw, recovered when interrupted.
 */
class CheckoutPlaceTest extends ProxyTestCase
{
    private FakeShopify $shopify;
    private string $ticket;

    protected function setUp(): void
    {
        parent::setUp();
        CheckoutOrders::$readyDelayMs = 0;
        CheckoutOrders::$limitLockWaitSeconds = 0;
        $this->shopify = (new FakeShopify(self::API))->install();
        $this->ticket = (string) Str::uuid();
    }

    private function body(array $override = []): array
    {
        return array_replace_recursive([
            'submissionId' => $this->ticket,
            'lines' => [['variantId' => 4455, 'quantity' => 1]],
            'contact' => ['phone' => '٠١٠ 0123-4567', 'email' => 'mohamed@example.com'],
            'address' => ['firstName' => 'Mohamed', 'lastName' => 'Khabiry', 'address1' => '6th october kmal elshenawy street',
                'city' => '6th of October', 'provinceCode' => 'GZ', 'countryCode' => 'EG', 'zip' => '12573', 'company' => 'ACME'],
            'shippingRateHandle' => 'rate-standard',
            'expectedTotal' => '867.95',
            'note' => 'Call before coming',
            'elapsedMs' => 60000,
        ], $override);
    }

    private function place(array $body = null, array $params = [])
    {
        return $this->postJson($this->signedUrl('/api/proxy/orders', $params), $body ?? $this->body());
    }

    private function status(string $ticket = null)
    {
        return $this->getJson($this->signedUrl('/api/proxy/orders/'.($ticket ?? $this->ticket)));
    }

    private function row(): ?CodSubmission
    {
        return CodSubmission::where('submission_id', $this->ticket)->first();
    }

    public function test_the_order_is_created_and_the_customer_goes_to_shopifys_thank_you_page()
    {
        $this->place()->assertStatus(201)->assertExactJson([
            'status' => 'created', 'orderName' => '#1001', 'statusPageUrl' => 'https://shop/orders/1001',
        ]);
        $this->assertSame(CodSubmission::CREATED, $this->row()->status);
        $this->assertSame('gid://shopify/Order/1001', $this->row()->order_id);
    }

    public function test_the_draft_is_unpaid_until_delivery_with_the_customers_details()
    {
        $this->place()->assertStatus(201);

        $input = $this->shopify->inputs['draftOrderCreate']['input'];
        $this->assertSame(['paymentTermsTemplateId' => 'gid://shopify/PaymentTermsTemplate/7'], $input['paymentTerms']);
        $this->assertSame('+201001234567', $input['phone']);
        $this->assertSame('mohamed@example.com', $input['email']);
        $this->assertSame(['shippingRateHandle' => 'rate-standard'], $input['shippingLine']);
        $this->assertSame('Call before coming', $input['note']);
        $this->assertSame($input['shippingAddress'], $input['billingAddress']);
        $this->assertSame('6th october kmal elshenawy street', $input['shippingAddress']['address1']);
        $this->assertSame(['laravel-template-dev', 'COD checkout', 'source:COD checkout', "submission-{$this->ticket}"], $input['tags']);
        $this->assertArrayNotHasKey('company', $input['shippingAddress']); // hidden by default
    }

    public function test_the_order_is_tidied_keeping_only_the_source_tag()
    {
        $this->place();

        $this->assertSame('COD checkout', $this->shopify->inputs['metafieldsSet']['metafields'][0]['value']);
        $this->assertSame(['laravel-template-dev', 'source:COD checkout', "submission-{$this->ticket}"], $this->shopify->inputs['tagsRemove']['tags']);
    }

    public function test_the_payment_terms_are_removed_once_the_order_exists()
    {
        $this->place()->assertStatus(201);

        $this->assertSame(['id' => 'gid://shopify/PaymentTerms/1001'], $this->shopify->inputs['paymentTermsDelete']);
        $this->assertNull($this->shopify->drafts['gid://shopify/DraftOrder/1']['order']['paymentTerms']);
    }

    public function test_the_order_is_still_created_when_removing_the_payment_terms_fails()
    {
        $this->shopify->failNext['paymentTermsDelete'] = 'unreachable';

        $this->place()->assertStatus(201)->assertJson(['orderName' => '#1001']);
    }

    public function test_the_hidden_source_field_is_created_once_when_missing()
    {
        $this->shopify->sourceFieldExists = false;

        $this->place()->assertStatus(201);
        $this->ticket = (string) Str::uuid();
        $this->place($this->body(['submissionId' => $this->ticket]))->assertStatus(201);

        $this->assertSame(1, $this->shopify->count('metafieldDefinitionCreate'));
        $this->assertSame(1, $this->shopify->count('metafieldDefinition'));
    }

    public function test_the_same_ticket_again_gives_the_same_order_never_a_second_one()
    {
        $this->place()->assertStatus(201);
        $this->place()->assertStatus(201)->assertJson(['orderName' => '#1001']);

        $this->assertSame(1, $this->shopify->count('draftOrderCreate'));
    }

    public function test_a_ticket_still_being_created_answers_processing()
    {
        $this->shopify->readyAfterCreate = false;
        $this->place()->assertStatus(202); // the first request left its ticket "creating"

        $this->place()->assertStatus(202)->assertJson(['status' => 'processing']);
        $this->assertSame(1, $this->shopify->count('draftOrderCreate'));
    }

    public function test_a_created_ticket_sent_with_a_different_order_still_gives_its_order()
    {
        // e.g. the customer logged in in another tab: the order exists, the page must follow it, never order again.
        $this->place()->assertStatus(201);

        $this->place($this->body(['address' => ['address1' => 'Another street']]))->assertStatus(201)->assertJson(['orderName' => '#1001']);
        $this->assertSame(1, $this->shopify->count('draftOrderCreate'));
    }

    public function test_a_ticket_being_created_sent_with_a_different_order_answers_processing()
    {
        $this->shopify->readyAfterCreate = false;
        $this->place()->assertStatus(202);

        $this->place($this->body(['address' => ['address1' => 'Another street']]))->assertStatus(202);
        $this->assertSame(1, $this->shopify->count('draftOrderCreate'));
    }

    public function test_an_abandoned_ticket_sent_with_a_different_order_is_refused()
    {
        $this->shopify->failNext['draftOrderCreate'] = 'unreachable';
        $this->place()->assertStatus(202);
        $this->travel(3)->minutes();
        $this->status()->assertJson(['status' => 'none']);

        $this->place($this->body(['address' => ['address1' => 'Another street']]))->assertStatus(409)->assertJson(['code' => 'submission_changed']);
    }

    public function test_a_changed_total_asks_the_customer_to_confirm()
    {
        $this->place($this->body(['expectedTotal' => '800.00']))->assertStatus(409)
            ->assertJson(['code' => 'price_changed', 'quote' => ['total' => '867.95']]);

        $this->assertSame(0, $this->shopify->count('draftOrderCreate'));
        $this->assertNull($this->row()); // the same ticket can be used after confirming
        $this->place()->assertStatus(201);
    }

    public function test_a_shipping_option_no_longer_offered_asks_the_customer_to_choose_again()
    {
        $this->place($this->body(['shippingRateHandle' => 'stale-rate']))->assertStatus(409)->assertJson(['code' => 'rate_unavailable']);
        $this->assertSame(0, $this->shopify->count('draftOrderCreate'));
    }

    public function test_problems_found_by_the_price_check_create_nothing()
    {
        $this->shopify->calc = FakeShopify::calculated(['lineItems' => [['variant' => ['inventoryQuantity' => 0]]]]);

        $this->place()->assertStatus(422)->assertJson(['code' => 'problems',
            'problems' => ['lines' => ['The Collection Snowboard: Liquid is out of stock.']]]);
        $this->assertSame(0, $this->shopify->count('draftOrderCreate'));
        $this->assertNull($this->row());
    }

    public function test_shopify_refusing_the_draft_creates_nothing()
    {
        $this->shopify->createUserErrors = [['field' => ['phone'], 'message' => 'Phone is invalid']];

        $this->place()->assertStatus(422)->assertJson(['code' => 'refused', 'message' => 'Phone is invalid']);
        $this->assertNull($this->row());
    }

    public function test_shopify_refusing_to_complete_deletes_the_draft()
    {
        $this->shopify->completeWorks = false;
        $this->shopify->completeUserErrors = [['message' => 'Not enough stock']];

        $this->place()->assertStatus(422)->assertJson(['code' => 'refused', 'message' => 'Not enough stock']);
        $this->assertSame(1, $this->shopify->count('draftOrderDelete'));
        $this->assertSame([], $this->shopify->drafts);
        $this->assertSame(CodSubmission::ABANDONED, $this->row()->status); // kept: a retry looks in Shopify first
        $this->assertNull($this->row()->draft_id);
    }

    public function test_a_draft_that_cannot_be_confirmed_deleted_keeps_the_ticket_open()
    {
        $this->shopify->completeWorks = false;
        $this->shopify->deleteFails = true;

        $this->place()->assertStatus(202);
        $this->assertSame(CodSubmission::CREATING, $this->row()->status);
        $this->assertNotNull($this->row()->draft_id);
    }

    public function test_a_draft_whose_total_changed_is_deleted_before_completing()
    {
        $this->shopify->createTotal = '900.00'; // a price changed between the check and the create

        $this->place()->assertStatus(409)->assertJson(['code' => 'price_changed']);
        $this->assertSame(0, $this->shopify->count('draftOrderComplete'));
        $this->assertSame([], $this->shopify->drafts);
        $this->assertNull($this->row());
    }

    public function test_a_request_that_lost_its_claim_stops_before_writing()
    {
        // While this request waits for the draft, its claim expires and another request takes the ticket.
        $this->shopify->onCall['draftReady'] = function () {
            CodSubmission::where('submission_id', $this->ticket)->update(['lock_token' => 'someone-else', 'locked_until' => now()->addMinute()]);
        };

        $this->place()->assertStatus(202);
        $this->assertSame(0, $this->shopify->count('draftOrderComplete'));
        $this->assertSame('someone-else', $this->row()->lock_token); // ours didn't release theirs
    }

    public function test_the_give_up_time_counts_from_the_last_attempt()
    {
        // First attempt lost, ticket abandoned.
        $this->shopify->failNext['draftOrderCreate'] = 'unreachable';
        $this->place()->assertStatus(202);
        $this->travel(10)->minutes();
        $this->status()->assertJson(['status' => 'none']);

        // The retry's create answer is lost too, and its draft doesn't show in search yet.
        $this->shopify->failNext['draftOrderCreate'] = 'lost';
        $this->shopify->onCall['draftOrders'] = fn (FakeShopify $f) => $f->drafts = array_map(fn ($d) => ['tags' => []] + $d, $f->drafts);
        $this->place()->assertStatus(202);

        $this->status()->assertJson(['status' => 'processing']); // not abandoned: the retry was just now
    }

    public function test_after_a_retried_ticket_succeeds_its_stray_drafts_are_deleted()
    {
        // Attempt 1 made draft 1 but we never heard back, and search can't see it yet.
        $this->shopify->failNext['draftOrderCreate'] = 'lost';
        $this->place()->assertStatus(202);
        $tags = $this->shopify->drafts['gid://shopify/DraftOrder/1']['tags'];
        $this->shopify->drafts['gid://shopify/DraftOrder/1']['tags'] = [];
        $this->travel(3)->minutes();
        $this->status()->assertJson(['status' => 'none']);

        // The retry makes draft 2; by the time it completes, draft 1 shows up.
        $this->shopify->onCall['draftOrderComplete'] = fn (FakeShopify $f) => $f->drafts['gid://shopify/DraftOrder/1']['tags'] = $tags;
        $this->place()->assertStatus(201);

        $this->assertArrayNotHasKey('gid://shopify/DraftOrder/1', $this->shopify->drafts);
        $this->assertNotNull($this->shopify->drafts['gid://shopify/DraftOrder/2']['order']);
    }

    public function test_a_draft_not_ready_in_time_is_finished_by_the_status_check()
    {
        $this->shopify->readyAfterCreate = false;

        $this->place()->assertStatus(202)->assertJson(['status' => 'processing']);
        $this->assertSame(0, $this->shopify->count('draftOrderDelete')); // not ready is not refused
        $this->status()->assertJson(['status' => 'processing']);

        $this->shopify->drafts['gid://shopify/DraftOrder/1']['ready'] = true;
        $this->status()->assertJson(['status' => 'created', 'orderName' => '#1001']);
        $this->place()->assertStatus(201)->assertJson(['orderName' => '#1001']);
    }

    public function test_busy_before_creating_frees_the_ticket()
    {
        $this->shopify->failNext['draftOrderCreate'] = 'busy';

        $this->place()->assertStatus(503)->assertJson(['code' => 'busy']);
        $this->assertNull($this->row());
        $this->place()->assertStatus(201);
    }

    public function test_unreachable_during_the_price_check_frees_the_ticket()
    {
        $this->shopify->failNext['draftOrderCalculate'] = 'unreachable';

        $this->place()->assertStatus(502)->assertJson(['code' => 'unreachable']);
        $this->assertNull($this->row());
    }

    public function test_a_lost_answer_while_creating_is_found_by_its_tag_and_finished()
    {
        $this->shopify->failNext['draftOrderCreate'] = 'lost'; // Shopify made the draft, we never heard back

        $this->place()->assertStatus(202)->assertJson(['status' => 'processing']);
        $this->assertNull($this->row()->draft_id);

        $this->status()->assertJson(['status' => 'created', 'orderName' => '#1001']);
        $this->assertSame(1, $this->shopify->count('draftOrderCreate'));
    }

    public function test_no_answer_while_creating_and_no_draft_abandons_the_ticket_without_deleting_it()
    {
        $this->shopify->failNext['draftOrderCreate'] = 'unreachable'; // nothing was made

        $this->place()->assertStatus(202);
        $this->status()->assertJson(['status' => 'processing']); // search may lag: wait

        $this->travel(3)->minutes();
        $this->status()->assertJson(['status' => 'none']);
        $this->assertSame(CodSubmission::ABANDONED, $this->row()->status); // kept, not deleted

        $this->place()->assertStatus(201); // the customer may try again with the same ticket
        $this->assertSame(2, $this->shopify->count('draftOrderCreate'));
    }

    public function test_a_retry_of_an_abandoned_ticket_finds_a_draft_that_appeared_late()
    {
        $this->shopify->failNext['draftOrderCreate'] = 'lost';
        $this->place()->assertStatus(202);
        $draft = array_key_first($this->shopify->drafts);
        $this->shopify->drafts[$draft]['tags'] = []; // Shopify's search doesn't show it yet

        $this->travel(3)->minutes();
        $this->status()->assertJson(['status' => 'none']);

        $this->shopify->drafts[$draft]['tags'] = ['laravel-template-dev', 'COD checkout', 'source:COD checkout', "submission-{$this->ticket}"];
        $this->place()->assertStatus(201)->assertJson(['orderName' => '#1001']);
        $this->assertSame(1, $this->shopify->count('draftOrderCreate')); // the late draft was used, no second one
    }

    public function test_only_one_request_at_a_time_works_on_a_ticket()
    {
        $this->shopify->failNext['draftOrderComplete'] = 'lost';
        $this->place()->assertStatus(202);
        CodSubmission::where('submission_id', $this->ticket)->update(['locked_until' => now()->addMinute()]); // another request holds it
        $calls = count($this->shopify->calls);

        $this->status()->assertJson(['status' => 'processing']);
        $this->assertCount($calls, $this->shopify->calls); // it didn't touch Shopify

        $this->travel(2)->minutes(); // the holder died: its claim expires
        $this->status()->assertJson(['status' => 'created']);
    }

    public function test_the_claim_is_released_after_each_request()
    {
        $this->shopify->readyAfterCreate = false;
        $this->place()->assertStatus(202);

        $this->assertNull($this->row()->locked_until);
    }

    public function test_too_many_orders_from_one_phone_number_today()
    {
        for ($i = 0; $i < CheckoutOrders::PHONE_PER_DAY; $i++) {
            $this->ticket = (string) Str::uuid();
            $this->place($this->body(['submissionId' => $this->ticket]))->assertStatus(201);
        }
        $this->ticket = (string) Str::uuid();

        $this->place($this->body(['submissionId' => $this->ticket]))->assertStatus(429)->assertJson(['code' => 'too_many']);
        \Illuminate\Support\Facades\DB::table('sessions')->update(['expires_at' => now()->addYear()]); // the store's token outlives the jump
        $this->travel(25)->hours();
        $this->place($this->body(['submissionId' => $this->ticket]))->assertStatus(201);
    }

    public function test_an_attempt_nobody_confirmed_stops_counting_after_ten_minutes()
    {
        $this->shopify->readyAfterCreate = false;
        for ($i = 0; $i < CheckoutOrders::PHONE_PER_DAY; $i++) {
            $this->ticket = (string) Str::uuid();
            $this->place($this->body(['submissionId' => $this->ticket]))->assertStatus(202);
        }
        $this->shopify->readyAfterCreate = true;
        \Illuminate\Support\Facades\DB::table('sessions')->update(['expires_at' => now()->addYear()]);
        $this->travel(11)->minutes();
        $this->ticket = (string) Str::uuid();

        $this->place($this->body(['submissionId' => $this->ticket]))->assertStatus(201);
    }

    public function test_orders_still_being_created_count_towards_the_phone_limit()
    {
        $this->shopify->readyAfterCreate = false; // each one stays "being created"
        for ($i = 0; $i < CheckoutOrders::PHONE_PER_DAY; $i++) {
            $this->ticket = (string) Str::uuid();
            $this->place($this->body(['submissionId' => $this->ticket]))->assertStatus(202);
        }
        $this->ticket = (string) Str::uuid();

        $this->place($this->body(['submissionId' => $this->ticket]))->assertStatus(429)->assertJson(['code' => 'too_many']);
    }

    public function test_new_orders_for_a_store_take_turns_at_the_limit_check()
    {
        // Another request is counting and registering a new order for this store right now.
        $other = \Illuminate\Support\Facades\Cache::lock('checkout:new-order:'.self::SHOP, 10);
        $this->assertTrue($other->get());

        $this->place()->assertStatus(503)->assertJson(['code' => 'busy']);
        $this->assertNull($this->row());
        $this->assertSame(0, $this->shopify->count('draftOrderCalculate'));

        $other->release();
        $this->place()->assertStatus(201);
    }

    public function test_a_retry_of_a_created_ticket_is_not_counted_against_the_limit()
    {
        for ($i = 0; $i < CheckoutOrders::PHONE_PER_DAY; $i++) {
            $this->ticket = (string) Str::uuid();
            $this->place($this->body(['submissionId' => $this->ticket]))->assertStatus(201);
        }

        $this->place($this->body(['submissionId' => $this->ticket]))->assertStatus(201);
    }

    public function test_the_hidden_bot_field_must_stay_empty()
    {
        $this->place($this->body(['website' => 'http://spam']))->assertStatus(422)->assertJsonValidationErrors(['website']);
        $this->assertSame(0, $this->shopify->count('draftOrderCalculate'));
    }

    public function test_a_form_filled_in_under_three_seconds_is_refused()
    {
        $this->place($this->body(['elapsedMs' => 1000]))->assertStatus(422)->assertJsonValidationErrors(['elapsedMs']);
    }

    public function test_a_governorate_that_does_not_exist_is_refused()
    {
        $response = $this->place($this->body(['address' => ['provinceCode' => 'ZZ']]))->assertStatus(422);

        $this->assertSame(['address.provinceCode' => ['Choose your governorate / region from the list.']], $response->json('errors'));
    }

    public function test_a_country_without_regions_needs_none()
    {
        $this->shopify->store['shop']['shipsToCountries'][] = 'FR';

        $this->place($this->body(['address' => ['countryCode' => 'FR', 'provinceCode' => null], 'contact' => ['phone' => '+33612345678']]))
            ->assertStatus(201);
    }

    public function test_each_device_has_its_own_limit_and_unsigned_requests_use_none()
    {
        for ($i = 0; $i < 12; $i++) {
            $this->postJson('/api/proxy/orders', $this->body())->assertStatus(401); // not through Shopify
        }
        for ($i = 0; $i < 30; $i++) {
            $this->postJson($this->signedUrl('/api/proxy/orders'), $this->body(['expectedTotal' => '1.00']), ['X-Forwarded-For' => '41.0.0.1'])->assertStatus(409);
        }
        $this->postJson($this->signedUrl('/api/proxy/orders'), $this->body(['expectedTotal' => '1.00']), ['X-Forwarded-For' => '41.0.0.1'])->assertStatus(429);
        $this->postJson($this->signedUrl('/api/proxy/orders'), $this->body(), ['X-Forwarded-For' => '41.0.0.2'])->assertStatus(201);
    }

    public function test_too_many_attempts_from_one_device()
    {
        for ($i = 0; $i < 30; $i++) {
            $this->place($this->body(['expectedTotal' => '1.00']))->assertStatus(409);
        }
        $this->place()->assertStatus(429);
    }

    public function test_a_lost_answer_while_completing_is_finished_by_the_status_check()
    {
        $this->shopify->failNext['draftOrderComplete'] = 'lost';

        $this->place()->assertStatus(202);
        $this->assertNotNull($this->row()->draft_id);

        $this->status()->assertJson(['status' => 'created', 'orderName' => '#1001']);
        $this->assertSame(1, count(array_filter($this->shopify->drafts, fn ($d) => $d['order'])));
    }

    public function test_status_of_an_unknown_ticket()
    {
        $this->status((string) Str::uuid())->assertExactJson(['status' => 'none']);
        $this->status('not-a-ticket')->assertExactJson(['status' => 'none']);
    }

    public function test_the_logged_in_customer_is_attached()
    {
        $this->place(null, ['logged_in_customer_id' => '77']);

        $this->assertSame(['customerId' => 'gid://shopify/Customer/77'], $this->shopify->inputs['draftOrderCreate']['input']['purchasingEntity']);
    }

    public function test_required_fields_and_phone_are_checked_before_anything()
    {
        $this->place($this->body(['contact' => ['phone' => '123'], 'address' => ['address1' => null, 'firstName' => null]]))
            ->assertStatus(422)
            ->assertJsonValidationErrors(['contact.phone', 'address.address1', 'address.firstName']);
        $this->assertSame(0, $this->shopify->count('draftOrderCalculate'));
    }

    public function test_the_merchant_requires_an_email()
    {
        $this->shopify->store['currentAppInstallation']['settings'] = ['jsonValue' => ['emailField' => 'required']];

        $this->place($this->body(['contact' => ['email' => null]]))->assertStatus(422)->assertJsonPath('errors', ['contact.email' => ['This field is required.']]);
    }

    public function test_a_country_the_store_does_not_deliver_to()
    {
        $response = $this->place($this->body(['address' => ['countryCode' => 'DE'], 'contact' => ['phone' => '+201001234567']]))->assertStatus(422);

        $this->assertSame(['address.countryCode' => ["We don't deliver to this country."]], $response->json('errors'));
    }

    public function test_the_same_phone_typed_differently_counts_as_one()
    {
        foreach (['01001234567', '+20 0100 123 4567', '00201001234567'] as $phone) {
            $this->ticket = (string) Str::uuid();
            $this->place($this->body(['submissionId' => $this->ticket, 'contact' => ['phone' => $phone]]))->assertStatus(201);
        }
        $this->ticket = (string) Str::uuid();

        $this->place($this->body(['submissionId' => $this->ticket, 'contact' => ['phone' => '+201001234567']]))->assertStatus(429);
    }

    public function test_the_phone_is_stored_only_as_a_hash()
    {
        $this->place();

        $this->assertSame(CheckoutOrders::phoneHash('+201001234567'), $this->row()->phone_hash);
        $this->assertStringNotContainsString('1001234567', json_encode($this->row()->toArray()));
    }
}
