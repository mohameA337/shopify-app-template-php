<?php

namespace App\Http\Controllers;

use App\Http\Requests\PlaceOrderRequest;
use App\Http\Requests\QuoteRequest;
use App\Lib\Checkout\AddressRules;
use App\Lib\Checkout\CheckoutOrders;
use App\Lib\Checkout\CheckoutPricing;
use App\Lib\Checkout\CheckoutStore;
use App\Lib\ShopifyAdmin;
use Illuminate\Http\Request;
use Illuminate\Support\Arr;
use Illuminate\Support\Str;

/**
 * The storefront checkout, reached through Shopify's app proxy
 * (store.com/apps/cod/*). Every route runs behind VerifyAppProxy, so the
 * request attributes (shop, customerId, pathPrefix, clientIp) are trusted.
 */
class CheckoutController extends Controller
{
    // The checkout page. Shopify renders this Liquid inside the store's theme;
    // the storefront script (the theme app embed) builds the checkout into the
    // div. Until it does (or if the embed is off), the customer can still go to
    // Shopify's checkout. Never put customer input here: Shopify runs the whole
    // answer as Liquid.
    public function page(Request $request)
    {
        $base = e($request->attributes->get('pathPrefix'));

        return response('<div id="cod-checkout" data-base="'.$base.'">'
            .'<p class="cod-fallback">Loading checkout… <a href="/checkout">Continue to checkout</a></p></div>')
            ->header('Content-Type', 'application/liquid');
    }

    // Everything the page needs before showing the form. A Shopify failure
    // loading the store answers by itself (see App\Exceptions\Shopify).
    public function config(Request $request)
    {
        $shop = $request->attributes->get('shop');
        $checkout = new CheckoutStore(new ShopifyAdmin($shop), $shop);
        $store = $checkout->store();
        $reason = CheckoutStore::unavailableReason($store);
        $customerId = $request->attributes->get('customerId');

        return response()->json([
            'available' => $reason === null,
            'reason' => $reason,
            'currency' => $store['currency'],
            'countries' => CheckoutStore::countries($store),
            'homeCountry' => $store['homeCountry'],
            // enabled and countries are already in "available" and "countries";
            // the payment terms id stays on the server.
            'settings' => Arr::except($store['settings'], ['enabled', 'countries']),
            'customer' => $reason === null && $customerId ? $checkout->customer($customerId) : null,
        ]);
    }

    // The price of the checkout as Shopify calculates it, with anything the
    // customer must fix ("problems"). Saves nothing.
    public function quote(QuoteRequest $request)
    {
        $shopify = new ShopifyAdmin($shop = $request->attributes->get('shop'));
        $store = (new CheckoutStore($shopify, $shop))->store();
        if ($reason = CheckoutStore::unavailableReason($store)) {
            return response()->json(['code' => 'unavailable', 'reason' => $reason], 422);
        }

        $quote = (new CheckoutPricing($shopify))->quote($request->checkout(), $store['settings']);
        return response()->json(['problems' => (object) $quote['problems']] + $quote); // {} even when empty
    }

    // A country's regions, for when the customer's browser can't reach
    // Shopify's address service itself. Only countries the store ships to.
    public function regions(Request $request, string $country)
    {
        $shop = $request->attributes->get('shop');
        $store = (new CheckoutStore(new ShopifyAdmin($shop), $shop))->store();
        if (!in_array($country, CheckoutStore::countries($store), true)) {
            return response()->json(['code' => 'unknown_country'], 404);
        }
        $rules = AddressRules::rules($country);
        return $rules ? response()->json($rules) : response()->json(['code' => 'unreachable'], 502);
    }

    // Creates the order, exactly once per submission ticket (see CheckoutOrders).
    public function place(PlaceOrderRequest $request)
    {
        $shopify = new ShopifyAdmin($shop = $request->attributes->get('shop'));
        $store = (new CheckoutStore($shopify, $shop))->store();
        if ($reason = CheckoutStore::unavailableReason($store)) {
            return response()->json(['code' => 'unavailable', 'reason' => $reason], 422);
        }
        $c = $request->checkout();
        if ($errors = $this->fieldErrors($c, $store['settings'], CheckoutStore::countries($store))) {
            return response()->json(['code' => 'invalid', 'errors' => $errors], 422);
        }

        [$status, $body] = $this->orders($shopify, $shop)
            ->place($request->input('submissionId'), $c, (string) $request->input('expectedTotal'), $store);
        return response()->json($body, $status);
    }

    // Where a submission stands; finishes one that was interrupted.
    public function status(Request $request, string $submissionId)
    {
        if (!Str::isUuid($submissionId)) {
            return response()->json(['status' => 'none']);
        }
        $shopify = new ShopifyAdmin($shop = $request->attributes->get('shop'));
        [$status, $body] = $this->orders($shopify, $shop)->status($submissionId);
        return response()->json($body, $status);
    }

    private function orders(ShopifyAdmin $shopify, string $shop): CheckoutOrders
    {
        return new CheckoutOrders($shopify, new CheckoutPricing($shopify), $shop);
    }

    // The merchant's field choices (required / optional / hidden) and countries.
    private function fieldErrors(array &$c, array $settings, array $countries): array
    {
        $errors = [];
        if (!in_array($c['address']['countryCode'], $countries, true)) {
            $errors['address.countryCode'] = ["We don't deliver to this country."];
        } elseif (($zones = AddressRules::zoneCodes($c['address']['countryCode'])) && !in_array($c['address']['provinceCode'] ?? null, $zones, true)) {
            $errors['address.provinceCode'] = ['Choose your governorate / region from the list.'];
        }
        $fields = ['emailField' => 'contact.email', 'address2Field' => 'address.address2', 'companyField' => 'address.company'];
        foreach ($fields as $setting => $path) {
            if ($settings[$setting] === 'hidden') {
                Arr::set($c, $path, null);
            } elseif ($settings[$setting] === 'required' && blank(Arr::get($c, $path))) {
                $errors[$path] = ['This field is required.'];
            }
        }
        $c['email'] = $c['contact']['email'];
        return $errors;
    }
}
