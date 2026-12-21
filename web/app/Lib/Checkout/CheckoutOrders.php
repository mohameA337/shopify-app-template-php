<?php

namespace App\Lib\Checkout;

use App\Exceptions\Shopify\ShopifyException;
use App\Exceptions\Shopify\ShopifyUnreachable;
use App\Lib\ShopifyAdmin;
use App\Models\CodSubmission;
use Illuminate\Contracts\Cache\LockTimeoutException;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Str;

/**
 * Creates a storefront order in Shopify exactly once, at exactly the price
 * the customer agreed to: draft order → wait until ready → complete → tidy.
 *
 * Each attempt carries a ticket (submissionId) made by the browser and reused
 * on retries. Its cod_submissions row stops duplicates:
 *  - only one row per ticket (unique key), so a retry or double click finds
 *    the first attempt instead of starting a second one;
 *  - only one request at a time may work on a ticket (claim(): locked_until +
 *    lock_token). The holder renews its claim before every write to Shopify
 *    and stops if it lost it; only the holder can release it. So a retry, a
 *    status check and the first request never create, complete or delete in
 *    parallel;
 *  - once Shopify may have a draft, the row is never deleted. If no draft can
 *    be found for a while, the ticket is "abandoned"; a retry with it searches
 *    Shopify for its draft again before creating one.
 * A draft is only ever completed for its own ticket. A stray draft (Shopify
 * created it but we never found it) is never completed by itself: it shows in
 * the admin's "Needs review" list.
 *
 * Methods return [httpStatus, body] for the controller.
 */
class CheckoutOrders
{
    public const APP_TAG = 'laravel-template-dev';
    public const SOURCE = 'COD checkout';

    // A "creating" ticket with no draft found in Shopify this long after its
    // last create was sent is abandoned (Shopify's draft search can lag about a minute).
    private const GIVE_UP_SECONDS = 120;
    // How long a claim lasts. Renewed before every write, so it only has to
    // cover the longest gap between two writes (a few calls of up to 15 s).
    private const LOCK_SECONDS = 120;
    // Orders created through the checkout: per phone number per day, per store per hour.
    public const PHONE_PER_DAY = 3;
    public const SHOP_PER_HOUR = 300;
    // An attempt nobody confirmed stops counting towards the limits after this.
    private const UNCONFIRMED_COUNTS_MINUTES = 10;

    private const CREATE_DRAFT = 'mutation ($input: DraftOrderInput!) {
      draftOrderCreate(input: $input) { draftOrder { id totalPriceSet { shopMoney { amount } } } userErrors { field message } }
    }';
    private const DRAFT_READY = 'query ($id: ID!) { draftOrder(id: $id) { ready order { id } } }';
    private const ORDER_FIELDS = 'id name statusPageUrl paymentTerms { id }';
    private const COMPLETE_DRAFT = 'mutation ($id: ID!) {
      draftOrderComplete(id: $id) { draftOrder { order { '.self::ORDER_FIELDS.' } } userErrors { message } }
    }';
    private const DRAFT_BY_ID = 'query ($id: ID!) { draftOrder(id: $id) { id ready tags order { '.self::ORDER_FIELDS.' } } }';
    private const FIND_DRAFT = 'query ($query: String!) { draftOrders(first: 10, query: $query) { nodes { id ready tags order { '.self::ORDER_FIELDS.' } } } }';
    private const DELETE_DRAFT = 'mutation ($id: ID!) { draftOrderDelete(input: { id: $id }) { deletedId userErrors { message } } }';

    // The hidden app field holding an order's source (the same one the admin
    // Orders page searches). Created once per store, with filtering on.
    private const SOURCE_FIELD = ['ownerType' => 'ORDER', 'namespace' => '$app', 'key' => 'source'];
    private const FIND_FIELD = 'query ($id: MetafieldDefinitionIdentifierInput!) {
      metafieldDefinition(identifier: $id) { id capabilities { adminFilterable { enabled } } }
    }';
    private const CREATE_FIELD = 'mutation ($definition: MetafieldDefinitionInput!) {
      metafieldDefinitionCreate(definition: $definition) { createdDefinition { id } userErrors { message } }
    }';
    private const SAVE_SOURCE = 'mutation ($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) { metafields { id } userErrors { message } }
    }';
    private const REMOVE_TAGS = 'mutation ($id: ID!, $tags: [String!]!) { tagsRemove(id: $id, tags: $tags) { userErrors { message } } }';
    private const REMOVE_TERMS = 'mutation ($id: ID!) { paymentTermsDelete(input: { paymentTermsId: $id }) { deletedId userErrors { message } } }';

    // Waiting for a new draft to be ready: up to 6 checks, 0.8 s apart (about 5 s).
    // Tests set the pause to 0.
    public static int $readyTries = 6;
    public static int $readyDelayMs = 800;
    // How long a new order waits for the store's limit lock (see takeTicket).
    public static int $limitLockWaitSeconds = 5;

    // The claim this request holds (see claim()).
    private ?string $token = null;

    public function __construct(private ShopifyAdmin $shopify, private CheckoutPricing $pricing, private string $shop)
    {
    }

    public function place(string $ticket, array $c, string $expectedTotal, array $store): array
    {
        $hash = hash('sha256', json_encode($c));
        $phoneHash = self::phoneHash($c['contact']['phone']);
        $row = $this->row($ticket);

        // ① Take the ticket: a new row, claimed by this request.
        $searchFirst = false;
        if (!$row) {
            [$row, $refusal] = $this->takeTicket($ticket, $hash, $phoneHash);
            if ($refusal) {
                return $refusal;
            }
        } elseif ($row->payload_hash === $hash && $row->status === CodSubmission::ABANDONED && $this->claim($row)) {
            // A retry of an attempt we lost track of: its draft may have appeared since.
            $row->update(['status' => CodSubmission::CREATING]);
            $searchFirst = true;
        } else {
            return $this->existing($row, $hash);
        }

        try {
            return $this->create($row, $ticket, $c, $expectedTotal, $store, $searchFirst);
        } finally {
            $this->unlock($ticket);
        }
    }

    // Where an attempt stands, finishing it if it was interrupted. Only one
    // request at a time does the finishing (claim); others answer "processing".
    public function status(string $ticket): array
    {
        $row = $this->row($ticket);
        if (!$row || $row->status === CodSubmission::ABANDONED) {
            return [200, ['status' => 'none']];
        }
        if ($row->status === CodSubmission::CREATED) {
            return [200, $this->created($row)];
        }
        if (!$this->claim($row)) {
            return [200, ['status' => 'processing']];
        }

        try {
            $draft = $this->findDraft($row);
            if ($draft) {
                [$code, $body] = $this->finish($row, $draft);
                return [200, $body + ['status' => $code === 201 ? 'created' : 'refused']];
            }
            if (($row->attempted_at ?? $row->created_at)->lt(now()->subSeconds(self::GIVE_UP_SECONDS))) {
                $row->update(['status' => CodSubmission::ABANDONED]);
                return [200, ['status' => 'none']];
            }
            return [200, ['status' => 'processing']];
        } catch (ShopifyException | LostClaim $e) {
            report($e);
            return [200, ['status' => 'processing']];
        } finally {
            $this->unlock($ticket);
        }
    }

    // ②–⑦ for a ticket this request holds.
    private function create(CodSubmission $row, string $ticket, array $c, string $expectedTotal, array $store, bool $searchFirst): array
    {
        $tags = [self::APP_TAG, self::SOURCE, 'source:'.self::SOURCE, "submission-{$ticket}"];
        $mayExist = $searchFirst; // could Shopify have a draft for this ticket?
        try {
            if ($searchFirst && ($draft = $this->findDraft($row))) {
                return $this->finish($row, $draft);
            }

            // ② Check and price again: things may have changed since the customer looked.
            $quote = $this->pricing->quote($c, $store['settings']);
            if ($quote['problems']) {
                return $this->release($row, $mayExist, 422, ['code' => 'problems', 'problems' => (object) $quote['problems'], 'quote' => ['problems' => (object) $quote['problems']] + $quote]);
            }
            if ($quote['shippingNeeded'] && !$quote['shippingRateHandle']) {
                return $this->release($row, $mayExist, 409, ['code' => 'rate_unavailable', 'quote' => $quote]);
            }
            if (abs((float) $quote['total'] - (float) $expectedTotal) >= 0.005) {
                return $this->release($row, $mayExist, 409, ['code' => 'price_changed', 'quote' => $quote]);
            }

            // ③ Create the draft, and remember its id at once. The give-up
            // time counts from this attempt (review #2).
            $this->renew($row);
            $row->update(['attempted_at' => now(), 'attempts' => $row->attempts + 1]);
            $mayExist = true;
            $created = $this->shopify->query(self::CREATE_DRAFT, ['input' => $this->draftInput($c, $store, $tags)])['draftOrderCreate'];
            if (!$created['draftOrder']) {
                // A clear "no": nothing was created by this call.
                return $this->release($row, $searchFirst, 422, ['code' => 'refused', 'message' => $this->userErrors($created['userErrors'])]);
            }
            $row->update(['draft_id' => $created['draftOrder']['id']]);

            // The draft's own total must still be what the customer agreed to
            // (a price or rate can change between the check and the create) (review #4).
            $draftTotal = $created['draftOrder']['totalPriceSet']['shopMoney']['amount'] ?? null;
            if ($draftTotal === null || abs((float) $draftTotal - (float) $expectedTotal) >= 0.005) {
                if (!$this->deleteDraft($row, $row->draft_id)) {
                    return [202, ['status' => 'processing']];
                }
                return $this->release($row, $searchFirst, 409, ['code' => 'price_changed', 'quote' => $this->pricing->quote($c, $store['settings'])]);
            }

            // ④–⑦ Complete it and save the result.
            return $this->finish($row, ['id' => $row->draft_id, 'tags' => $tags, 'order' => null]);
        } catch (LostClaim $e) {
            return [202, ['status' => 'processing']]; // another request carries on with this ticket
        } catch (ShopifyException $e) {
            // Busy, unavailable and our own errors are a clear "nothing done";
            // only "unreachable" leaves it unknown whether the draft was made.
            $unknown = $e instanceof ShopifyUnreachable && $mayExist;
            if (!$row->draft_id && !$unknown && !$searchFirst) {
                $row->delete();
                throw $e;
            }
            report($e);
            return [202, ['status' => 'processing']];
        }
    }

    // A second request for a ticket already taken. An order that exists or is
    // being made is answered as such whatever was sent this time (the page then
    // follows it, never orders again) (review #6). Only an abandoned ticket
    // sent with a different order is refused: the page makes a new ticket.
    private function existing(CodSubmission $row, string $hash): array
    {
        if ($row->status === CodSubmission::CREATED) {
            return [201, $this->created($row)];
        }
        if ($row->status === CodSubmission::ABANDONED && $row->payload_hash !== $hash) {
            return [409, ['code' => 'submission_changed']];
        }
        return [202, ['status' => 'processing']];
    }

    // A new ticket: check the limits and insert the row as one step. The
    // store's lock makes simultaneous new orders take turns for these two
    // quick queries, so they can't all pass the count before any is inserted.
    // The unique (shop, submission_id) still lets only one request create a ticket.
    // Returns [row, null] when this request holds the new ticket, or [row|null, response].
    private function takeTicket(string $ticket, string $hash, string $phoneHash): array
    {
        $lock = Cache::lock("checkout:new-order:{$this->shop}", 10);
        try {
            $lock->block(self::$limitLockWaitSeconds);
        } catch (LockTimeoutException $e) {
            return [null, [503, ['code' => 'busy', 'message' => 'The store is busy. Please try again in a moment.']]];
        }
        try {
            if ($limit = $this->overLimit($phoneHash)) {
                return [null, [429, ['code' => 'too_many', 'message' => $limit]]];
            }
            $this->token = (string) Str::uuid();
            $isNew = CodSubmission::insertOrIgnore([
                'shop' => $this->shop, 'submission_id' => $ticket, 'payload_hash' => $hash, 'phone_hash' => $phoneHash,
                'status' => CodSubmission::CREATING, 'locked_until' => now()->addSeconds(self::LOCK_SECONDS),
                'lock_token' => $this->token, 'created_at' => now(), 'updated_at' => now(),
            ]) === 1;
        } finally {
            $lock->release();
        }
        $row = $this->row($ticket);
        if (!$isNew) {
            $this->token = null;
            return [$row, $this->existing($row, $hash)];
        }
        return [$row, null];
    }

    // Too many orders: from this phone number today, or for this store this
    // hour. Orders still being created count too, for a while (an attempt
    // nobody came back to check would otherwise count for a whole day).
    private function overLimit(string $phoneHash): ?string
    {
        $created = CodSubmission::where('shop', $this->shop)->where(fn ($q) => $q
            ->where('status', CodSubmission::CREATED)
            ->orWhere(fn ($q) => $q->where('status', CodSubmission::CREATING)
                ->where('created_at', '>', now()->subMinutes(self::UNCONFIRMED_COUNTS_MINUTES))));
        if ((clone $created)->where('phone_hash', $phoneHash)->where('created_at', '>', now()->subDay())->count() >= self::PHONE_PER_DAY) {
            return 'This phone number has placed too many orders today. Please contact the store.';
        }
        if ((clone $created)->where('created_at', '>', now()->subHour())->count() >= self::SHOP_PER_HOUR) {
            return 'The store is receiving too many orders right now. Please try again later.';
        }
        return null;
    }

    // Lets only one request at a time work on a ticket: an atomic update that
    // succeeds for exactly one of several requests. Expires if the holder dies.
    private function claim(CodSubmission $row): bool
    {
        $token = (string) Str::uuid();
        $claimed = CodSubmission::where('id', $row->id)
            ->where('status', '!=', CodSubmission::CREATED) // a finished ticket is never reopened
            ->where(fn ($q) => $q->whereNull('locked_until')->orWhere('locked_until', '<', now()))
            ->update(['locked_until' => now()->addSeconds(self::LOCK_SECONDS), 'lock_token' => $token]) === 1;
        $this->token = $claimed ? $token : null;
        return $claimed;
    }

    // Before each write to Shopify: extend the claim, or stop if another
    // request took it over (ours expired) (review #3).
    private function renew(CodSubmission $row): void
    {
        $renewed = $this->token && CodSubmission::where('id', $row->id)->where('lock_token', $this->token)
            ->update(['locked_until' => now()->addSeconds(self::LOCK_SECONDS)]) === 1;
        if (!$renewed) {
            throw new LostClaim("Lost the claim on ticket {$row->submission_id}.");
        }
    }

    // Only the holder releases its claim (review #3).
    private function unlock(string $ticket): void
    {
        if ($this->token) {
            CodSubmission::where('shop', $this->shop)->where('submission_id', $ticket)->where('lock_token', $this->token)
                ->update(['locked_until' => null, 'lock_token' => null]);
            $this->token = null;
        }
    }

    public static function phoneHash(string $phone): string
    {
        return hash_hmac('sha256', $phone, (string) config('app.key'));
    }

    // ④ wait until ready, ⑤ complete, ⑥ tidy, ⑦ remember the order.
    // Shopify refusing to complete deletes the draft (an old cart must never
    // be completed later) and frees the ticket.
    private function finish(CodSubmission $row, array $draft): array
    {
        $order = $draft['order'];
        if (!$order) {
            $this->waitUntilReady($draft['id']);
            $this->renew($row);
            $result = $this->shopify->query(self::COMPLETE_DRAFT, ['id' => $draft['id']])['draftOrderComplete'];
            $order = $result['draftOrder']['order'] ?? null;
            if (!$order) {
                $now = $this->shopify->query(self::DRAFT_BY_ID, ['id' => $draft['id']])['draftOrder'];
                $order = $now['order'] ?? null;
                if (!$order && $now && !$now['ready']) {
                    return [202, ['status' => 'processing']]; // not refused, just not ready yet
                }
                if (!$order) {
                    // Refused. The ticket is kept (abandoned), not deleted: a retry
                    // with it looks in Shopify first (review #3).
                    if (!$this->deleteDraft($row, $draft['id'])) {
                        return [202, ['status' => 'processing']];
                    }
                    return $this->release($row, true, 422, ['code' => 'refused', 'message' => $this->userErrors($result['userErrors'])]);
                }
            }
        }

        $this->tidy($order, $draft['tags']);
        $this->removePaymentTerms($order);
        if ($row->attempts > 1) {
            $this->deleteStrayDrafts($row, $draft['id']);
        }
        $row->update(['status' => CodSubmission::CREATED, 'order_id' => $order['id'],
            'order_name' => $order['name'], 'status_page_url' => $order['statusPageUrl']]);
        return [201, $this->created($row)];
    }

    // The full draft order: the priced part plus who, where, unpaid terms and tags.
    private function draftInput(array $c, array $store, array $tags): array
    {
        $input = CheckoutPricing::input($c);
        $input['billingAddress'] = $input['shippingAddress'];
        $input['phone'] = $c['contact']['phone'];
        $input['paymentTerms'] = ['paymentTermsTemplateId' => $store['codTermsId']]; // "Due on fulfillment" = unpaid until delivery
        $input['tags'] = $tags;
        if (!empty($c['note'])) {
            $input['note'] = $c['note'];
        }
        return $input;
    }

    // Shopify prepares a new draft in the background; completing it too early fails.
    private function waitUntilReady(string $draftId): void
    {
        for ($i = 0; $i < self::$readyTries; $i++) {
            $draft = $this->shopify->query(self::DRAFT_READY, ['id' => $draftId])['draftOrder'];
            if (!$draft || $draft['ready'] || $draft['order']) {
                return;
            }
            usleep(self::$readyDelayMs * 1000);
        }
    }

    // Deletes a draft and makes sure it's gone. False when that can't be
    // confirmed: the outcome is unknown, so the ticket must be kept (review #3).
    private function deleteDraft(CodSubmission $row, string $draftId): bool
    {
        $this->renew($row);
        $deleted = $this->shopify->query(self::DELETE_DRAFT, ['id' => $draftId])['draftOrderDelete']['deletedId'] ?? null;
        if (!$deleted && $this->shopify->query(self::DRAFT_BY_ID, ['id' => $draftId])['draftOrder'] !== null) {
            return false;
        }
        $row->update(['draft_id' => null]);
        return true;
    }

    // After an order for a ticket that was tried more than once: delete any
    // other open draft of the same ticket, so a stray copy can never be
    // completed from "Needs review" (review #2). Best effort.
    private function deleteStrayDrafts(CodSubmission $row, string $keptDraftId): void
    {
        try {
            $tag = "submission-{$row->submission_id}";
            $nodes = $this->shopify->query(self::FIND_DRAFT, ['query' => "tag:'{$tag}'"])['draftOrders']['nodes'];
            foreach ($nodes as $draft) {
                if ($draft['id'] !== $keptDraftId && !$draft['order'] && in_array($tag, $draft['tags'], true)) {
                    $this->shopify->query(self::DELETE_DRAFT, ['id' => $draft['id']]);
                }
            }
        } catch (ShopifyException $e) {
            report($e);
        }
    }

    // The ticket's draft: by id when it was saved, otherwise by its tag (the
    // connection or the server died between creating it and saving the id).
    // With several (a retried ticket), the one that became an order wins.
    private function findDraft(CodSubmission $row): ?array
    {
        if ($row->draft_id) {
            return $this->shopify->query(self::DRAFT_BY_ID, ['id' => $row->draft_id])['draftOrder'];
        }
        $tag = "submission-{$row->submission_id}";
        $nodes = $this->shopify->query(self::FIND_DRAFT, ['query' => "tag:'{$tag}'"])['draftOrders']['nodes'];
        $mine = collect($nodes)->filter(fn ($d) => in_array($tag, $d['tags'], true));
        $draft = $mine->first(fn ($d) => $d['order']) ?? $mine->first();
        if ($draft) {
            $row->update(['draft_id' => $draft['id']]);
        }
        return $draft;
    }

    // ⑥ The source goes into the hidden field first; only then are the internal
    // tags removed, so the order can never lose both (it would vanish from the
    // Orders page). The plain "COD checkout" tag stays on purpose. Best effort:
    // the order exists either way.
    private function tidy(array $order, array $tags): void
    {
        try {
            if (!$this->ensureSourceField()) {
                return;
            }
            $saved = $this->shopify->query(self::SAVE_SOURCE, ['metafields' => [[
                'ownerId' => $order['id'], 'namespace' => '$app', 'key' => 'source',
                'type' => 'single_line_text_field', 'value' => self::SOURCE,
            ]]])['metafieldsSet'];
            if ($saved['userErrors']) {
                return;
            }
            $this->shopify->query(self::REMOVE_TAGS, ['id' => $order['id'], 'tags' => array_values(array_diff($tags, [self::SOURCE]))]);
        } catch (ShopifyException $e) {
            report($e);
        }
    }

    // The "Due on fulfillment" terms only exist to create the order unpaid
    // (a draft completed without them is marked paid). Once the order exists
    // they're removed: it stays "Payment pending" with the full amount to
    // collect, and the admin no longer shows "Due when entire order is
    // fulfilled", like a storefront cash on delivery order. Best effort.
    private function removePaymentTerms(array $order): void
    {
        $termsId = $order['paymentTerms']['id'] ?? null;
        if (!$termsId) {
            return;
        }
        try {
            $this->shopify->query(self::REMOVE_TERMS, ['id' => $termsId]);
        } catch (ShopifyException $e) {
            report($e);
        }
    }

    // True once the hidden source field exists with filtering on. Remembered
    // per store once true; a failure is tried again next time.
    private function ensureSourceField(): bool
    {
        $key = "checkout:source-field:{$this->shop}";
        if (Cache::get($key)) {
            return true;
        }
        $found = $this->shopify->query(self::FIND_FIELD, ['id' => self::SOURCE_FIELD])['metafieldDefinition'];
        $ok = $found
            ? $found['capabilities']['adminFilterable']['enabled']
            : (bool) $this->shopify->query(self::CREATE_FIELD, ['definition' => self::SOURCE_FIELD + [
                'name' => 'Order source', 'type' => 'single_line_text_field',
                'capabilities' => ['adminFilterable' => ['enabled' => true]],
            ]])['metafieldDefinitionCreate']['createdDefinition'];
        if ($ok) {
            Cache::forever($key, true);
        }
        return $ok;
    }

    private function row(string $ticket): ?CodSubmission
    {
        return CodSubmission::where('shop', $this->shop)->where('submission_id', $ticket)->first();
    }

    // Nothing was created: free the ticket so the same one can be tried again.
    // If an earlier attempt with this ticket may have left a draft in Shopify,
    // the row is kept (abandoned) so a retry searches for that draft first.
    private function release(CodSubmission $row, bool $mayExist, int $status, array $body): array
    {
        $mayExist ? $row->update(['status' => CodSubmission::ABANDONED]) : $row->delete();
        return [$status, $body];
    }

    private function created(CodSubmission $row): array
    {
        return ['status' => 'created', 'orderName' => $row->order_name, 'statusPageUrl' => $row->status_page_url];
    }

    private function userErrors(array $errors): string
    {
        return collect($errors)->pluck('message')->join(' ') ?: "The store couldn't create this order.";
    }
}
