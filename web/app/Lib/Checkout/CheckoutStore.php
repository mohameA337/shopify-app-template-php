<?php

namespace App\Lib\Checkout;

use App\Exceptions\Shopify\ShopifyException;
use App\Lib\ShopifyAdmin;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Log;

/**
 * What the checkout needs to know about a store before showing the form:
 * its Shopify rules (currency, ship-to countries, "Due on fulfillment" terms),
 * the merchant's checkout settings, and the logged-in customer's details.
 */
class CheckoutStore
{
    // The store's data is remembered this long. Our settings are cleared
    // straight away when saved (forget); Shopify's own settings (shipping
    // countries, currency) show up after at most this long.
    private const CACHE_MINUTES = 5;

    public const FIELD_OPTIONS = ['required', 'optional', 'hidden'];

    public const DEFAULT_SETTINGS = [
        'enabled' => true,
        'codLabel' => 'Cash on Delivery (COD)',
        'codNote' => 'Pay the courier when your order arrives.',
        'emailField' => 'optional',
        'address2Field' => 'optional',
        'companyField' => 'hidden',
        'showDiscountField' => true,
        'minTotal' => null,
        'maxTotal' => null,
        'maxQuantity' => 10,
        'countries' => [], // empty = every country the store ships to
    ];

    private const STORE_QUERY = '{
      shop { currencyCode shipsToCountries billingAddress { countryCodeV2 } }
      paymentTermsTemplates { id paymentTermsType }
      currentAppInstallation { settings: metafield(namespace: "$app", key: "checkout") { jsonValue } }
    }';

    private const CUSTOMER_QUERY = 'query ($id: ID!) {
      customer(id: $id) {
        firstName lastName
        defaultEmailAddress { emailAddress }
        defaultPhoneNumber { phoneNumber }
        defaultAddress { id }
        addresses(first: 10) { id firstName lastName company address1 address2 city provinceCode countryCodeV2 zip phone }
      }
    }';

    public function __construct(private ShopifyAdmin $shopify, private string $shop)
    {
    }

    public static function cacheKey(string $shop): string
    {
        return "checkout:store:{$shop}";
    }

    // Called after the merchant saves settings, so the next checkout reads them fresh.
    public static function forget(string $shop): void
    {
        Cache::forget(self::cacheKey($shop));
    }

    // The store's rules and the merchant's settings, remembered per store.
    // If Shopify fails, nothing is remembered: the next request tries again.
    public function store(): array
    {
        return Cache::remember(self::cacheKey($this->shop), now()->addMinutes(self::CACHE_MINUTES), fn () => $this->load());
    }

    // Reads the store from Shopify now and replaces the remembered copy
    // (after the merchant saves settings).
    public function refresh(): array
    {
        $store = $this->load();
        Cache::put(self::cacheKey($this->shop), $store, now()->addMinutes(self::CACHE_MINUTES));
        return $store;
    }

    private function load(): array
    {
        $data = $this->shopify->query(self::STORE_QUERY);
        return [
            'currency' => $data['shop']['currencyCode'],
            'countries' => $data['shop']['shipsToCountries'],
            'homeCountry' => $data['shop']['billingAddress']['countryCodeV2'] ?? null,
            'codTermsId' => self::codTermsId($data['paymentTermsTemplates']),
            'settings' => self::cleanSettings($data['currentAppInstallation']['settings']['jsonValue'] ?? []),
        ];
    }

    // The checkout's countries: where the store ships, narrowed to the
    // merchant's choice when they made one.
    public static function countries(array $store): array
    {
        $chosen = $store['settings']['countries'];
        return $chosen ? array_values(array_intersect($store['countries'], $chosen)) : $store['countries'];
    }

    // Why the checkout can't be used for this store, or null when it can.
    public static function unavailableReason(array $store): ?string
    {
        if (!$store['settings']['enabled']) {
            return 'disabled';
        }
        if (!$store['codTermsId']) {
            return 'no_payment_terms';
        }
        if (!self::countries($store)) {
            return 'no_countries';
        }
        return null;
    }

    // The logged-in customer's details for pre-filling, or null. Never
    // remembered (personal, may have just changed). Any failure means "treat
    // as a guest": the customer types their details instead of the page failing.
    public function customer(string $customerId): ?array
    {
        if (!ctype_digit($customerId)) {
            return null;
        }
        try {
            $customer = $this->shopify->query(self::CUSTOMER_QUERY, ['id' => "gid://shopify/Customer/{$customerId}"])['customer'] ?? null;
        } catch (ShopifyException $e) {
            Log::warning('Checkout could not load a customer: '.class_basename($e).': '.$e->getMessage());
            return null;
        }
        if (!$customer) {
            return null;
        }

        $defaultId = $customer['defaultAddress']['id'] ?? null;
        return [
            'firstName' => $customer['firstName'],
            'lastName' => $customer['lastName'],
            'email' => $customer['defaultEmailAddress']['emailAddress'] ?? null,
            'phone' => $customer['defaultPhoneNumber']['phoneNumber'] ?? null,
            'addresses' => array_map(fn ($a) => [
                'id' => $a['id'],
                'firstName' => $a['firstName'],
                'lastName' => $a['lastName'],
                'company' => $a['company'],
                'address1' => $a['address1'],
                'address2' => $a['address2'],
                'city' => $a['city'],
                'provinceCode' => $a['provinceCode'],
                'countryCode' => $a['countryCodeV2'],
                'zip' => $a['zip'],
                'phone' => $a['phone'],
                'default' => $a['id'] === $defaultId,
            ], $customer['addresses'] ?? []),
        ];
    }

    // "Due on fulfillment": makes the order unpaid until the courier collects.
    private static function codTermsId(array $templates): ?string
    {
        foreach ($templates as $template) {
            if ($template['paymentTermsType'] === 'FULFILLMENT') {
                return $template['id'];
            }
        }
        return null;
    }

    // The merchant's saved settings, made safe: unknown keys are dropped and
    // any missing or invalid value falls back to its default. Shared with the
    // settings save route, so only valid settings are ever used or saved.
    public static function cleanSettings($saved): array
    {
        $saved = is_array($saved) ? $saved : [];
        $d = self::DEFAULT_SETTINGS;
        $text = fn ($key, $max, $allowEmpty) => is_string($saved[$key] ?? null)
            && mb_strlen(trim($saved[$key])) <= $max && ($allowEmpty || trim($saved[$key]) !== '')
            ? trim($saved[$key]) : $d[$key];
        $bool = fn ($key) => is_bool($saved[$key] ?? null) ? $saved[$key] : $d[$key];
        $field = fn ($key) => in_array($saved[$key] ?? null, self::FIELD_OPTIONS, true) ? $saved[$key] : $d[$key];
        $money = fn ($key) => is_numeric($saved[$key] ?? null) && $saved[$key] >= 0 ? (string) $saved[$key] : null;

        $settings = [
            'enabled' => $bool('enabled'),
            'codLabel' => $text('codLabel', 60, false),
            'codNote' => $text('codNote', 300, true),
            'emailField' => $field('emailField'),
            'address2Field' => $field('address2Field'),
            'companyField' => $field('companyField'),
            'showDiscountField' => $bool('showDiscountField'),
            'minTotal' => $money('minTotal'),
            'maxTotal' => $money('maxTotal'),
            'maxQuantity' => is_int($saved['maxQuantity'] ?? null) && $saved['maxQuantity'] >= 1 && $saved['maxQuantity'] <= 999
                ? $saved['maxQuantity'] : $d['maxQuantity'],
            'countries' => is_array($saved['countries'] ?? null)
                ? array_values(array_unique(array_filter($saved['countries'], fn ($c) => is_string($c) && preg_match('/^[A-Z]{2}$/', $c))))
                : $d['countries'],
        ];
        // A minimum above the maximum can't be right: ignore both.
        if ($settings['minTotal'] !== null && $settings['maxTotal'] !== null && (float) $settings['minTotal'] > (float) $settings['maxTotal']) {
            $settings['minTotal'] = $settings['maxTotal'] = null;
        }
        return $settings;
    }
}
