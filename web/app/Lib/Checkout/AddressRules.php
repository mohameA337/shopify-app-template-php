<?php

namespace App\Lib\Checkout;

use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Http;

/**
 * A country's official regions (governorates, provinces, states), from
 * Shopify's public address service: the same list Shopify's checkout and our
 * checkout page show. Shopify accepts any region code on a draft order, so the
 * server checks it here. Remembered for a day per country.
 */
class AddressRules
{
    private const SERVICE = 'https://atlas.shopifysvc.com/graphql';
    private const QUERY = 'query ($country: SupportedCountry!) {
      country(countryCode: $country, locale: EN) { labels { zone } formatting { edit } zones { code name } }
    }';

    // A country's regions and whether it uses postal codes, or null when the
    // service can't be reached (then nothing is remembered and the region
    // isn't checked). The checkout page also uses this when the customer's
    // browser can't reach the service itself.
    public static function rules(string $country): ?array
    {
        $key = "address:rules:{$country}";
        if (Cache::has($key)) {
            return Cache::get($key);
        }
        try {
            $response = Http::timeout(5)->post(self::SERVICE, ['query' => self::QUERY, 'variables' => ['country' => $country]]);
        } catch (\Throwable $e) {
            return null;
        }
        $data = $response->json('data.country');
        if (!$response->successful() || !is_array($data['zones'] ?? null)) {
            return null;
        }
        $rules = [
            'zones' => array_map(fn ($z) => ['code' => $z['code'], 'name' => $z['name']], $data['zones']),
            'zoneLabel' => $data['labels']['zone'] ?? null,
            'usesPostalCode' => str_contains($data['formatting']['edit'] ?? '{zip}', '{zip}'),
        ];
        Cache::put($key, $rules, now()->addDay());
        return $rules;
    }

    // The region codes of a country ([] when it has none), or null when unknown.
    public static function zoneCodes(string $country): ?array
    {
        $rules = self::rules($country);
        return $rules === null ? null : array_column($rules['zones'], 'code');
    }
}
