<?php

namespace App\Http\Controllers;

use App\Services\OrderApi;
use App\Services\OrderQuote;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;

/**
 * Orders live in Shopify only. Every order this app creates carries the
 * APP_TAG and a unique "submission-<uuid>" tag; the tag is how a retried or
 * interrupted submission finds its order again instead of creating another.
 */
class OrderController extends Controller
{
    public const APP_TAG = 'laravel-template-dev';
    public const SOURCES = ['WhatsApp', 'Phone', 'Instagram', 'Facebook', 'In person', 'Other'];

    private const PAYMENT = ['PENDING', 'AUTHORIZED', 'PARTIALLY_PAID', 'PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'VOIDED', 'EXPIRED'];
    // Fulfillment statuses Shopify's order search can filter by.
    private const FULFILLMENT = ['UNFULFILLED' => 'unfulfilled', 'PARTIALLY_FULFILLED' => 'partial', 'FULFILLED' => 'fulfilled',
        'ON_HOLD' => 'on_hold', 'SCHEDULED' => 'scheduled', 'REQUEST_DECLINED' => 'request_declined'];
    private const UNCONFIRMED = 'Shopify did not confirm the order. Check the submission in Orders before trying again.';

    private function api(Request $request): OrderApi
    {
        return new OrderApi($request->attributes->get('shopifySession'));
    }

    private function pricing(Request $request): array
    {
        $decimal = 'required|regex:/^\d{1,9}(\.\d{1,3})?$/';
        return $request->validate([
            'items' => 'required|array|min:1|max:50',
            'items.*' => 'array:id,quantity',
            'items.*.id' => ['required','distinct','regex:#^gid://shopify/ProductVariant/[0-9]+$#D'],
            'items.*.quantity' => 'required|integer|min:1|max:999',
            'shipping' => $decimal,
            'discountType' => 'required|in:fixed,percent',
            'discount' => $request->discountType === 'percent' ? 'required|numeric|between:0,100|regex:/^\d+(\.\d{1,2})?$/' : $decimal,
            'discountCode' => ['nullable', 'string', 'max:255', 'regex:/^[^\s,]+$/u'],
            'customerId' => ['nullable','regex:#^gid://shopify/Customer/[0-9]+$#D'],
            'email' => 'nullable|email|max:254',
            'destination' => 'nullable|array:countryCode,address1,city,zip',
            'destination.countryCode' => 'nullable|string|size:2|alpha',
            'destination.address1' => 'nullable|string|max:200',
            'destination.city' => 'nullable|string|max:100',
            'destination.zip' => 'nullable|string|max:20',
        ], ['discountCode.regex' => 'Enter one code without spaces.']);
    }

    public function preview(Request $request, OrderQuote $quote)
    {
        return $quote->calculate($this->api($request), $this->pricing($request))[0];
    }

    public function customers(Request $request)
    {
        $text = $request->validate(['query' => 'required|string|min:2|max:100'])['query'];
        $query = preg_replace('/[^\pL\pN@.+_-]+/u', ' ', $text);
        if (!trim($query)) {
            return [];
        }
        $query = preg_match('/^\+?[0-9 ]+$/', $query) ? 'phone:'.str_replace(' ', '', $query) : trim($query);
        return $this->api($request)->query('customers', ['query' => $query.'*'])['customers']['nodes'];
    }

    /** Shopify's "Due on fulfillment" terms: the order is created unpaid, as cash on delivery is. */
    private function codTerms(OrderApi $api): ?string
    {
        $templates = collect($api->query('payment-terms', [])['paymentTermsTemplates'] ?? []);
        $template = $templates->firstWhere('paymentTermsType', 'FULFILLMENT') ?? $templates->firstWhere('paymentTermsType', 'RECEIPT');
        return $template['id'] ?? null;
    }

    /** The draft created for a submission, if Shopify has one. */
    private function findDraft(OrderApi $api, string $submission): ?array
    {
        $tag = 'submission-'.$submission;
        $drafts = $api->query('draft-find', ['query' => "tag:'$tag'"])['draftOrders']['nodes'] ?? [];
        return collect($drafts)->first(fn ($d) => in_array($tag, $d['tags'] ?? [], true));
    }

    /** Returns the order for an existing draft, finishing it first if it's still open. */
    private function resume(OrderApi $api, array $draft)
    {
        return !empty($draft['order']['id']) ? $this->created($draft['order']) : $this->finishDraft($api, $draft['id']);
    }

    public function store(Request $request, OrderQuote $quote)
    {
        $api = $this->api($request);
        $data = $request->validate([
            'submission' => 'required|uuid', 'revision' => 'required|string|size:64',
            'source' => ['required', 'in:'.implode(',', self::SOURCES)], 'note' => 'nullable|string|max:1000',
            'address' => 'required|array:firstName,lastName,phone,address1,address2,city,province,countryCode,zip',
            'address.firstName' => 'required|string|max:80', 'address.lastName' => 'required|string|max:80',
            'address.phone' => ['required','string','regex:/^\+[1-9][0-9]{6,14}$/D'],
            'address.address1' => 'required|string|max:200', 'address.address2' => 'nullable|string|max:200',
            'address.city' => 'required|string|max:100', 'address.province' => 'nullable|string|max:100',
            'address.countryCode' => 'required|string|size:2|alpha', 'address.zip' => 'nullable|string|max:20',
        ]);
        $pricing = $this->pricing($request);
        // Price for the real delivery address, whatever the browser sent as a preview destination.
        $pricing['destination'] = array_filter([
            'countryCode' => $data['address']['countryCode'], 'address1' => $data['address']['address1'],
            'city' => $data['address']['city'], 'zip' => $data['address']['zip'] ?? null,
        ], fn ($v) => $v !== null && $v !== '');
        $key = $data['submission'];

        // A repeat of a submission Shopify already has: return or finish that order, never a second one.
        if ($draft = $this->findDraft($api, $key)) {
            return $this->resume($api, $draft);
        }

        [$summary, $draft] = $quote->calculate($api, $pricing);
        if (!hash_equals($summary['revision'], $data['revision'])) {
            return response()->json(['message' => 'Prices changed. Review the updated totals.', 'quote' => $summary], 409);
        }
        $terms = $this->codTerms($api);
        if (!$terms) {
            return response()->json(['message' => 'Shopify has no “Due on fulfillment” payment terms for this store, so the order can’t be created unpaid.'], 422);
        }

        $draft['shippingAddress'] = array_filter($data['address'], fn ($v) => $v !== null && $v !== '');
        $draft['phone'] = $data['address']['phone'];
        $draft['paymentTerms'] = ['paymentTermsTemplateId' => $terms];
        $draft['tags'] = [self::APP_TAG, $data['source'], 'source:'.$data['source'], 'payment:cod', 'submission-'.$key];
        $draft['customAttributes'] = [
            ['key' => 'Payment method', 'value' => 'Cash on delivery'],
            ['key' => 'Created by staff ID', 'value' => (string) $request->attributes->get('staffId')],
        ];
        if (!empty($data['note'])) {
            $draft['note'] = $data['note'];
        }

        $message = self::UNCONFIRMED;
        try {
            $created = $api->query('draft-create', ['input' => $draft])['draftOrderCreate'];
            if (!empty($created['draftOrder']['id'])) {
                return $this->finishDraft($api, $created['draftOrder']['id']);
            }
            if (!empty($created['userErrors'])) {
                return response()->json(['message' => implode(' ', array_column($created['userErrors'], 'message')), 'rejected' => true], 422);
            }
        } catch (\Symfony\Component\HttpKernel\Exception\HttpExceptionInterface $e) {
            if ($e->getStatusCode() === 403) {
                $message = $e->getMessage().' The order may already exist. Check Orders before resubmitting.';
            }
        } catch (\Throwable $e) {
            // Never repeat an ambiguous write or expose the order payload to logs.
        }
        return response()->json(['message' => $message, 'uncertain' => true], 409);
    }

    /** Turns the draft into a real order. Safe to repeat on the same draft. */
    private function finishDraft(OrderApi $api, string $draftId)
    {
        try {
            $done = $api->query('draft-complete', ['id' => $draftId])['draftOrderComplete'];
        } catch (\Throwable $e) {
            return response()->json(['message' => self::UNCONFIRMED, 'uncertain' => true], 409);
        }
        if (!empty($done['draftOrder']['order']['id'])) {
            return $this->created($done['draftOrder']['order']);
        }
        if (!empty($done['userErrors'])) {
            // Remove the refused draft so a later retry with a changed cart can't complete the old one.
            // The form in the app still holds everything that was typed.
            try {
                $api->query('draft-delete', ['id' => $draftId]);
            } catch (\Throwable $e) {
                // It then shows under "Needs review", where it can be finished or deleted in Shopify.
            }
            return response()->json(['message' => implode(' ', array_column($done['userErrors'], 'message')), 'rejected' => true], 422);
        }
        return response()->json(['message' => self::UNCONFIRMED, 'uncertain' => true], 409);
    }

    private function created(array $order): array
    {
        return ['name' => $order['name'], 'id' => $order['id']];
    }

    public function check(Request $request, string $submission)
    {
        $api = $this->api($request);
        if ($draft = $this->findDraft($api, $submission)) {
            return $this->resume($api, $draft);
        }
        abort(404, 'Shopify has no order for this submission.');
    }

    public function index(Request $request)
    {
        $data = $request->validate([
            'after' => 'nullable|string|max:500',
            'search' => 'nullable|string|max:100',
            'source' => ['nullable', 'in:'.implode(',', self::SOURCES)],
            'payment' => ['nullable', 'in:'.implode(',', self::PAYMENT)],
            'fulfillment' => ['nullable', 'in:'.implode(',', array_keys(self::FULFILLMENT))],
            'cancelled' => 'nullable|in:yes,no',
            'status' => 'nullable|in:unconfirmed',
            'from' => 'nullable|date_format:Y-m-d',
            'until' => 'nullable|date_format:Y-m-d',
            'tz' => 'nullable|timezone:all',
        ]);
        $api = $this->api($request);

        if (($data['status'] ?? null) === 'unconfirmed') {
            // Drafts this app started but Shopify never turned into orders.
            $result = $api->query('app-drafts', ['query' => self::searchQuery($data, true), 'after' => $data['after'] ?? null])['draftOrders'];
            $items = array_map(fn ($draft) => [
                'key' => self::submissionOf($draft['tags'] ?? []) ?? $draft['id'],
                'status' => 'unknown', 'name' => $draft['name'], 'number' => null,
                'date' => $draft['createdAt'],
                'customer' => $draft['customer']['displayName'] ?? $draft['shippingAddress']['name'] ?? null,
                'source' => self::sourceOf($draft['tags'] ?? []),
                'money' => $draft['totalPriceSet']['shopMoney'],
                'payment' => null, 'fulfillment' => null, 'cancelled' => false, 'available' => false,
            ], $result['nodes']);
        } else {
            $result = $api->query('app-orders', ['query' => self::searchQuery($data), 'after' => $data['after'] ?? null])['orders'];
            $items = array_map(fn ($order) => [
                'key' => self::submissionOf($order['tags'] ?? []) ?? $order['id'],
                'status' => 'succeeded', 'name' => $order['name'], 'number' => basename($order['id']),
                'date' => $order['createdAt'],
                'customer' => $order['customer']['displayName'] ?? $order['shippingAddress']['name'] ?? null,
                'source' => self::sourceOf($order['tags'] ?? []),
                'money' => $order['currentTotalPriceSet']['shopMoney'],
                'payment' => $order['displayFinancialStatus'], 'fulfillment' => $order['displayFulfillmentStatus'],
                'cancelled' => !empty($order['cancelledAt']), 'available' => true,
            ], $result['nodes']);
        }

        return ['items' => $items, 'next' => $result['pageInfo']['hasNextPage'] ? $result['pageInfo']['endCursor'] : null];
    }

    private static function submissionOf(array $tags): ?string
    {
        foreach ($tags as $tag) {
            if (preg_match('/^submission-([0-9a-f-]{36})$/i', $tag, $m)) {
                return $m[1];
            }
        }
        return null;
    }

    private static function sourceOf(array $tags): ?string
    {
        foreach ($tags as $tag) {
            $name = str_starts_with($tag, 'source:') ? substr($tag, 7) : $tag;
            if (in_array($name, self::SOURCES, true)) {
                return $name;
            }
        }
        return null;
    }

    /** Builds a Shopify search string. Typed text can't add filters. */
    public static function searchQuery(array $data, bool $drafts = false): string
    {
        $parts = ["tag:'".self::APP_TAG."'"];
        if ($drafts) {
            $parts[] = 'status:open';
        }
        // Plain words only; a leading "-" would mean "exclude" in Shopify search.
        $words = preg_split('/\s+/', preg_replace('/[^\pL\pN@.+#_\- ]+/u', ' ', $data['search'] ?? ''));
        $text = implode(' ', array_filter(array_map(fn ($w) => ltrim($w, '-'), $words), 'strlen'));
        if ($text !== '') {
            // Lower-case so OR / NOT are searched for, not treated as operators.
            $parts[] = mb_strtolower($text);
        }
        if (!empty($data['source'])) {
            $parts[] = "tag:'source:".$data['source']."'";
        }
        if (!$drafts) {
            if (!empty($data['payment'])) {
                $parts[] = 'financial_status:'.strtolower($data['payment']);
            }
            if (!empty($data['fulfillment'])) {
                $parts[] = 'fulfillment_status:'.self::FULFILLMENT[$data['fulfillment']];
            }
            if (($data['cancelled'] ?? null) === 'yes') {
                $parts[] = 'status:cancelled';
            } elseif (($data['cancelled'] ?? null) === 'no') {
                $parts[] = '-status:cancelled';
            }
        }
        // Calendar days in the staff member's timezone.
        $tz = $data['tz'] ?? 'UTC';
        if (!empty($data['from'])) {
            $parts[] = "created_at:>='".Carbon::createFromFormat('Y-m-d', $data['from'], $tz)->startOfDay()->toIso8601String()."'";
        }
        if (!empty($data['until'])) {
            $parts[] = "created_at:<'".Carbon::createFromFormat('Y-m-d', $data['until'], $tz)->startOfDay()->addDay()->toIso8601String()."'";
        }
        return implode(' ', $parts);
    }
}
