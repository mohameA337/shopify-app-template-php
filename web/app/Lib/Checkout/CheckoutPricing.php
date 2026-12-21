<?php

namespace App\Lib\Checkout;

use App\Lib\ShopifyAdmin;

/**
 * Prices a checkout with Shopify's own calculator (draftOrderCalculate):
 * the merchant's prices, automatic discounts, discount code, shipping rates
 * for the address and taxes. Nothing is saved. Creating the order (Part 5)
 * uses the same input, so the customer pays exactly what they were shown.
 *
 * A checkout ($c) looks like:
 *   lines: [{ variantId: 4455, quantity: 1, properties: { Engraving: "Ali" } }]
 *   address: { countryCode, provinceCode, city, zip, (firstName, lastName, address1…) }
 *   email, discountCode, shippingRateHandle, customerId (signed, from the proxy)
 */
class CheckoutPricing
{
    private const CALCULATE = 'mutation ($input: DraftOrderInput!) {
      draftOrderCalculate(input: $input) {
        calculatedDraftOrder {
          currencyCode taxesIncluded discountCodes
          lineItems {
            name quantity requiresShipping
            originalUnitPriceSet { shopMoney { amount } }
            originalTotalSet { shopMoney { amount } }
            variant { id inventoryQuantity inventoryPolicy inventoryItem { tracked } product { status publishedAt isGiftCard } }
          }
          platformDiscounts { code title automaticDiscount totalAmount { amount } }
          availableShippingRates { handle title price { amount } }
          totalLineItemsPriceSet { shopMoney { amount } }
          totalShippingPriceSet { shopMoney { amount } }
          totalTaxSet { shopMoney { amount } }
          totalPriceSet { shopMoney { amount } }
          warnings { field message }
        }
        userErrors { field message }
      }
    }';

    private const ADDRESS_FIELDS = ['firstName', 'lastName', 'company', 'address1', 'address2', 'city', 'provinceCode', 'countryCode', 'zip', 'phone'];

    public function __construct(private ShopifyAdmin $shopify)
    {
    }

    // The part of a Shopify draft order that decides the price. No prices:
    // only which products, how many, where to, and which discount/shipping.
    public static function input(array $c): array
    {
        $input = [
            'lineItems' => array_map(fn ($line) => [
                'variantId' => "gid://shopify/ProductVariant/{$line['variantId']}",
                'quantity' => $line['quantity'],
                'customAttributes' => array_map(fn ($key, $value) => ['key' => (string) $key, 'value' => (string) $value],
                    array_keys($line['properties'] ?? []), array_values($line['properties'] ?? [])),
            ], $c['lines']),
            'acceptAutomaticDiscounts' => true,
            'discountCodes' => !empty($c['discountCode']) ? [$c['discountCode']] : [],
        ];
        $address = array_filter(array_intersect_key($c['address'] ?? [], array_flip(self::ADDRESS_FIELDS)), fn ($v) => $v !== null && $v !== '');
        if (!empty($address['countryCode'])) {
            $input['shippingAddress'] = $address;
        }
        if (!empty($c['customerId'])) {
            $input['purchasingEntity'] = ['customerId' => "gid://shopify/Customer/{$c['customerId']}"];
        }
        if (!empty($c['email'])) {
            $input['email'] = $c['email'];
        }
        if (!empty($c['shippingRateHandle'])) {
            $input['shippingLine'] = ['shippingRateHandle' => $c['shippingRateHandle']];
        }
        return $input;
    }

    // The price of the checkout, as Shopify calculates it, plus "problems":
    // anything the customer must fix before ordering, by field.
    public function quote(array $c, array $settings): array
    {
        $result = $this->calculate($c);

        // A logged-in customer Shopify no longer has (account deleted): price as a guest.
        if (($result['unknownCustomer'] ?? false) && !empty($c['customerId'])) {
            $c['customerId'] = null;
            $result = $this->calculate($c);
        }

        // Shopify silently uses its first rate when the chosen one isn't valid
        // (any more). Never price with a rate the customer didn't choose.
        if (!empty($c['shippingRateHandle']) && $result['calc'] && !$this->offers($result['calc'], $c['shippingRateHandle'])) {
            $c['shippingRateHandle'] = null;
            $result = $this->calculate($c);
        }
        if ($result['problems']) {
            return $this->emptyQuote($result['problems']);
        }

        $calc = $result['calc'];
        $problems = $this->problems($c, $calc, $settings);
        $total = $this->money($calc['totalPriceSet']);

        return [
            'currency' => $calc['currencyCode'],
            'taxesIncluded' => $calc['taxesIncluded'],
            'lines' => array_map(fn ($line) => [
                'variantId' => $line['variant'] ? (int) basename($line['variant']['id']) : null,
                'name' => $line['name'],
                'quantity' => $line['quantity'],
                'unitPrice' => $this->money($line['originalUnitPriceSet']),
                'total' => $this->money($line['originalTotalSet']),
            ], $calc['lineItems']),
            'discounts' => array_map(fn ($d) => [
                'label' => $d['code'] ?: $d['title'],
                'automatic' => $d['automaticDiscount'],
                'amount' => $this->amount($d['totalAmount']['amount']),
            ], $calc['platformDiscounts']),
            'shippingNeeded' => $this->shippingNeeded($calc),
            'shippingRates' => array_map(fn ($r) => [
                'handle' => $r['handle'],
                'title' => $r['title'],
                'price' => $this->amount($r['price']['amount']),
            ], $calc['availableShippingRates']),
            'shippingRateHandle' => $c['shippingRateHandle'] ?? null,
            'subtotal' => $this->money($calc['totalLineItemsPriceSet']),
            'shipping' => $this->money($calc['totalShippingPriceSet']),
            'tax' => $this->money($calc['totalTaxSet']),
            'total' => $total,
            'problems' => $problems,
        ];
    }

    // One call to Shopify's calculator. A refusal (userErrors) is a problem
    // for the customer, not a failure: e.g. a product that no longer exists.
    private function calculate(array $c): array
    {
        $answer = $this->shopify->query(self::CALCULATE, ['input' => self::input($c)])['draftOrderCalculate'];
        if (!$answer['userErrors']) {
            return ['calc' => $answer['calculatedDraftOrder'], 'problems' => []];
        }
        $errors = collect($answer['userErrors']);
        $about = fn (string $pattern) => $errors->contains(fn ($e) => preg_match($pattern, implode('.', (array) $e['field']).' '.$e['message']));
        if ($about('/purchasingEntity|customer/i')) {
            return ['calc' => null, 'problems' => [], 'unknownCustomer' => true];
        }
        if ($about('/lineItems|variant|product/i')) {
            return ['calc' => null, 'problems' => ['lines' => ['A product in your cart is no longer available. Please update your cart.']]];
        }
        if ($about('/address|country|province|zip|city/i')) {
            return ['calc' => null, 'problems' => ['address' => $errors->pluck('message')->join(' ')]];
        }
        return ['calc' => null, 'problems' => ['order' => $errors->pluck('message')->join(' ')]];
    }

    private function problems(array $c, array $calc, array $settings): array
    {
        $problems = [];

        // Per product variant, not per line: the same variant can be on several
        // lines (e.g. with different engravings), and the limits are for the total.
        $byVariant = [];
        foreach ($calc['lineItems'] as $line) {
            $key = $line['variant']['id'] ?? $line['name'];
            $byVariant[$key] ??= ['line' => $line, 'quantity' => 0];
            $byVariant[$key]['quantity'] += $line['quantity'];
        }
        foreach ($byVariant as ['line' => $line, 'quantity' => $quantity]) {
            $variant = $line['variant'];
            $product = $variant['product'] ?? null;
            if (!$product || $product['status'] !== 'ACTIVE' || !$product['publishedAt']) {
                $problems['lines'][] = "{$line['name']} isn't available.";
            } elseif ($product['isGiftCard']) {
                $problems['lines'][] = "Gift cards can't be paid on delivery.";
            } elseif ($variant['inventoryItem']['tracked'] && $variant['inventoryPolicy'] === 'DENY' && $variant['inventoryQuantity'] < $quantity) {
                $left = max($variant['inventoryQuantity'], 0);
                $problems['lines'][] = $left ? "Only {$left} left of {$line['name']}." : "{$line['name']} is out of stock.";
            }
            if ($quantity > $settings['maxQuantity']) {
                $problems['lines'][] = "You can order up to {$settings['maxQuantity']} of {$line['name']}.";
            }
        }

        // Shopify silently skips a code it won't apply: say why instead.
        if (!empty($c['discountCode']) && !in_array(mb_strtolower($c['discountCode']), array_map('mb_strtolower', $calc['discountCodes']), true)) {
            $reasons = collect($calc['warnings'])->filter(fn ($w) => str_contains(strtolower($w['field'] ?? ''), 'discount'))->pluck('message');
            $problems['discountCode'] = $reasons->join(' ') ?: "The code “{$c['discountCode']}” can't be used on this order.";
        }

        if (!$this->shippingNeeded($calc)) {
            $problems['lines'][] = 'This order has nothing to deliver, so it can’t be paid on delivery.';
        } elseif (!empty($c['address']['countryCode']) && !$calc['availableShippingRates']) {
            $problems['shipping'] = "We don't ship to this address.";
        }

        $total = (float) $this->money($calc['totalPriceSet']);
        if ($settings['minTotal'] !== null && $total < (float) $settings['minTotal']) {
            $problems['total'] = "Orders must be at least {$settings['minTotal']} {$calc['currencyCode']}.";
        } elseif ($settings['maxTotal'] !== null && $total > (float) $settings['maxTotal']) {
            $problems['total'] = "Orders paid on delivery can be at most {$settings['maxTotal']} {$calc['currencyCode']}.";
        }

        return $problems;
    }

    private function offers(array $calc, string $handle): bool
    {
        return collect($calc['availableShippingRates'])->contains('handle', $handle);
    }

    private function shippingNeeded(array $calc): bool
    {
        return collect($calc['lineItems'])->contains('requiresShipping', true);
    }

    private function emptyQuote(array $problems): array
    {
        return ['currency' => null, 'taxesIncluded' => null, 'lines' => [], 'discounts' => [], 'shippingNeeded' => null,
            'shippingRates' => [], 'shippingRateHandle' => null, 'subtotal' => null, 'shipping' => null, 'tax' => null,
            'total' => null, 'problems' => $problems];
    }

    private function money(?array $set): string
    {
        return $this->amount($set['shopMoney']['amount'] ?? '0');
    }

    // Shopify writes "118.0"; always two decimals: "118.00". Kept as text so
    // the amount stays exact.
    private function amount(string $amount): string
    {
        return number_format((float) $amount, 2, '.', '');
    }
}
