<?php

namespace App\Services;

use Illuminate\Validation\ValidationException;

/**
 * Prices an order with Shopify's own draft order calculator, so Shopify
 * discount codes, custom discounts and Shopify taxes apply exactly as they
 * would in Shopify admin. Returns a summary for the UI and the draft order
 * input used to create the order.
 */
class OrderQuote
{
    private int $scale;
    private string $currency;

    private function units(string $amount): int
    {
        [$whole, $fraction] = array_pad(explode('.', $amount, 2), 2, '');
        if (!preg_match('/^\d{1,9}(\.\d+)?$/D', $amount) || trim(substr($fraction, $this->scale), '0') !== '') {
            throw ValidationException::withMessages(['amount' => "Enter a valid {$this->currency} amount with up to {$this->scale} decimals."]);
        }
        return (int) ($whole.substr(str_pad($fraction, $this->scale, '0'), 0, $this->scale));
    }

    private function amount(int $units): string
    {
        $sign = $units < 0 ? '-' : '';
        $digits = str_pad((string) abs($units), $this->scale + 1, '0', STR_PAD_LEFT);
        return $sign.($this->scale ? substr($digits, 0, -$this->scale).'.'.substr($digits, -$this->scale) : $digits);
    }

    /** Shopify money strings ("41.9", "12") to minor units of the shop currency. */
    private function shopify($money): int
    {
        $text = (string) ($money['shopMoney']['amount'] ?? $money['amount'] ?? '0');
        if (!preg_match('/^(-?)(\d+)(?:\.(\d+))?$/D', $text, $m)) {
            return 0;
        }
        $fraction = str_pad($m[3] ?? '', $this->scale + 1, '0');
        $units = (int) ($m[2].substr($fraction, 0, $this->scale));
        if ((int) $fraction[$this->scale] >= 5) {
            $units++;
        }
        return $m[1] === '-' ? -$units : $units;
    }

    public function calculate(OrderApi $api, array $input): array
    {
        $catalog = $api->query('catalog', ['ids' => array_column($input['items'], 'id')]);
        $this->currency = $catalog['shop']['currencyCode'];
        $this->scale = match ($this->currency) {
            'BIF','CLP','DJF','GNF','ISK','JPY','KMF','KRW','PYG','RWF','UGX','VND','VUV','XAF','XOF','XPF' => 0,
            'BHD','IQD','JOD','KWD','LYD','OMR','TND' => 3,
            default => 2,
        };

        $lines = [];
        foreach ($input['items'] as $i => $item) {
            $variant = $catalog['nodes'][$i] ?? null;
            $qty = (int) $item['quantity'];
            if (!$variant || $variant['id'] !== $item['id'] || $variant['product']['status'] !== 'ACTIVE') {
                throw ValidationException::withMessages(['items' => 'A selected variant is unavailable. Remove it and browse again.']);
            }
            if ($variant['inventoryItem']['tracked'] && $variant['inventoryPolicy'] === 'DENY'
                && $variant['inventoryQuantity'] < $qty) {
                throw ValidationException::withMessages(['items' => $variant['displayName'].' has insufficient stock.']);
            }
            $lines[] = ['variantId' => $variant['id'], 'quantity' => $qty];
        }

        $shipping = $this->units($input['shipping']);
        $percent = $input['discountType'] === 'percent';
        $custom = $percent ? (float) $input['discount'] : $this->units($input['discount']);
        $code = trim((string) ($input['discountCode'] ?? ''));

        $draft = [
            'lineItems' => $lines,
            'acceptAutomaticDiscounts' => false,
            'discountCodes' => $code === '' ? [] : [$code],
            'shippingLine' => ['title' => 'Standard delivery',
                'priceWithCurrency' => ['amount' => $this->amount($shipping), 'currencyCode' => $this->currency]],
        ];
        if ($custom > 0) {
            $draft['appliedDiscount'] = [
                'title' => 'Custom discount',
                'valueType' => $percent ? 'PERCENTAGE' : 'FIXED_AMOUNT',
                'value' => $percent ? $custom : (float) $this->amount($custom),
            ];
        }
        // Who and where affect which codes apply and how Shopify taxes the order.
        if (!empty($input['customerId'])) {
            $draft['purchasingEntity'] = ['customerId' => $input['customerId']];
        }
        if (!empty($input['email'])) {
            $draft['email'] = $input['email'];
        }
        $destination = array_filter($input['destination'] ?? [], fn ($v) => $v !== null && $v !== '');
        if (!empty($destination['countryCode'])) {
            $draft['shippingAddress'] = $destination;
        }

        $result = $api->query('draft-calculate', ['input' => $draft])['draftOrderCalculate'];
        if (!empty($result['userErrors']) || empty($result['calculatedDraftOrder'])) {
            $message = implode(' ', array_column($result['userErrors'] ?? [], 'message')) ?: 'Shopify could not price this order.';
            throw ValidationException::withMessages(['items' => $message]);
        }
        $calc = $result['calculatedDraftOrder'];

        // Shopify skips codes it won't apply; tell staff why instead of silently ignoring it.
        if ($code !== '') {
            $applied = array_map('mb_strtolower', $calc['discountCodes'] ?? []);
            if (!in_array(mb_strtolower($code), $applied, true)) {
                $reasons = collect($calc['warnings'] ?? [])
                    ->filter(fn ($w) => str_contains(strtolower($w['field'] ?? '').' '.strtolower($w['errorCode'] ?? ''), 'discount'))
                    ->pluck('message')->filter()->unique()->values();
                throw ValidationException::withMessages(['discountCode' => $reasons->isNotEmpty()
                    ? $reasons->implode(' ')
                    : "The code “{$code}” can't be used on this order."]);
            }
        }

        $subtotal = $this->shopify($calc['totalLineItemsPriceSet']);
        $codes = [];
        $codeTotal = 0;
        foreach ($calc['platformDiscounts'] ?? [] as $discount) {
            $amount = $this->shopify($discount['totalAmount']);
            $codeTotal += $amount;
            $codes[] = ['code' => $discount['code'] ?? null, 'title' => $discount['title'],
                'summary' => $discount['shortSummary'] ?? '', 'amount' => $this->amount($amount)];
        }
        $totalDiscount = $this->shopify($calc['totalDiscountsSet']);
        $customAmount = max(0, $totalDiscount - $codeTotal);
        if (!$percent && $custom > $subtotal) {
            throw ValidationException::withMessages(['discount' => 'Discount cannot exceed the subtotal.']);
        }

        $items = [];
        foreach ($calc['lineItems'] as $line) {
            $items[] = ['id' => $line['variant']['id'] ?? null, 'quantity' => $line['quantity'], 'name' => $line['name'],
                'price' => $this->amount($this->shopify($line['originalUnitPriceSet'])),
                'total' => $this->amount($this->shopify($line['originalTotalSet']))];
        }

        $summary = [
            'items' => $items,
            'currency' => $calc['currencyCode'] ?? $this->currency,
            'included' => (bool) $calc['taxesIncluded'],
            'subtotal' => $this->amount($subtotal),
            'codes' => $codes,
            'discount' => $this->amount($customAmount),
            'shipping' => $this->amount($this->shopify($calc['totalShippingPriceSet'])),
            'tax' => $this->amount($this->shopify($calc['totalTaxSet'])),
            'total' => $this->amount($this->shopify($calc['totalPriceSet'])),
        ];
        $summary['revision'] = hash('sha256', json_encode([$api->shop(), $summary, $draft]));
        return [$summary, $draft];
    }
}
