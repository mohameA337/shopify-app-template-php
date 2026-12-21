<?php

namespace App\Http\Controllers;

use App\Lib\Checkout\CheckoutStore;
use App\Lib\ShopifyAdmin;
use Illuminate\Http\Request;
use Illuminate\Support\Arr;
use Illuminate\Support\Facades\Validator;

/**
 * The merchant's checkout settings, for the admin's "Checkout settings" page.
 * Runs behind shopify.auth: only staff logged into this store's admin.
 * Settings are kept in Shopify (an app metafield on this installation); saving
 * clears the storefront's cached copy so the checkout uses them straight away.
 */
class CheckoutSettingsController extends Controller
{
    private const INSTALLATION = '{ currentAppInstallation { id } }';
    private const SAVE = 'mutation ($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) { metafields { id } userErrors { field message } }
    }';

    public function show(Request $request)
    {
        $shop = $this->shop($request);
        $store = (new CheckoutStore(new ShopifyAdmin($shop), $shop))->store();
        return response()->json($this->answer($store));
    }

    public function update(Request $request)
    {
        $fieldOption = 'in:'.implode(',', CheckoutStore::FIELD_OPTIONS);
        $validator = Validator::make($request->all(), [
            'enabled' => ['required', 'boolean'],
            'codLabel' => ['required', 'string', 'max:60'],
            'codNote' => ['nullable', 'string', 'max:300'],
            'emailField' => ['required', $fieldOption],
            'address2Field' => ['required', $fieldOption],
            'companyField' => ['required', $fieldOption],
            'showDiscountField' => ['required', 'boolean'],
            'minTotal' => ['nullable', 'numeric', 'min:0'],
            'maxTotal' => ['nullable', 'numeric', 'min:0'],
            'maxQuantity' => ['required', 'integer', 'min:1', 'max:999'],
            'countries' => ['present', 'array'],
            'countries.*' => ['string', 'regex:/^[A-Z]{2}$/'],
        ]);
        $validator->after(function ($v) use ($request) {
            $min = $request->input('minTotal');
            $max = $request->input('maxTotal');
            if (is_numeric($min) && is_numeric($max) && (float) $min > (float) $max) {
                $v->errors()->add('maxTotal', 'The maximum must be at least the minimum.');
            }
        });
        if ($validator->fails()) {
            return response()->json(['errors' => $validator->errors()], 422);
        }

        // The same cleaning the checkout uses, so what's saved is what's used.
        $data = $validator->validated();
        $data['maxQuantity'] = (int) $data['maxQuantity'];
        $data['codNote'] = $data['codNote'] ?? ''; // emptied by the merchant: no note (Laravel turns "" into null)
        foreach (['enabled', 'showDiscountField'] as $key) {
            $data[$key] = filter_var($data[$key], FILTER_VALIDATE_BOOLEAN);
        }
        $settings = CheckoutStore::cleanSettings($data);

        $shop = $this->shop($request);
        $shopify = new ShopifyAdmin($shop);
        $installation = $shopify->query(self::INSTALLATION)['currentAppInstallation']['id'];
        $saved = $shopify->query(self::SAVE, ['metafields' => [[
            'ownerId' => $installation, 'namespace' => '$app', 'key' => 'checkout',
            'type' => 'json', 'value' => json_encode($settings),
        ]]])['metafieldsSet'];
        if ($saved['userErrors']) {
            return response()->json(['message' => collect($saved['userErrors'])->pluck('message')->join(' ')], 422);
        }

        // Read the store again from Shopify and put it straight into the cache
        // (not just forget it): the storefront's next request gets the new settings.
        $store = (new CheckoutStore($shopify, $shop))->refresh();
        return response()->json($this->answer($store));
    }

    private function shop(Request $request): string
    {
        return $request->attributes->get('shopifySession')->getShop();
    }

    // The settings plus what the page needs to explain them.
    private function answer(array $store): array
    {
        // A chosen country the store no longer ships to isn't shown (it can't
        // be unticked on the page, and the checkout ignores it anyway).
        $settings = $store['settings'];
        $settings['countries'] = array_values(array_intersect($settings['countries'], $store['countries']));
        return [
            'settings' => $settings,
            'shipsToCountries' => $store['countries'],
            'currency' => $store['currency'],
            'unavailableReason' => CheckoutStore::unavailableReason($store),
        ];
    }
}
