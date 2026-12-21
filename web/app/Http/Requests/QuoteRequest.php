<?php

namespace App\Http\Requests;

use Illuminate\Contracts\Validation\Validator;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Http\Exceptions\HttpResponseException;

/**
 * The checkout the storefront asks to price. Laravel runs these rules before
 * the controller; anything malformed is answered with 422 and the field errors.
 * Business rules (stock, shipping, the merchant's limits) are checked later,
 * against Shopify.
 */
class QuoteRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true; // VerifyAppProxy already checked the request came from Shopify.
    }

    public function rules(): array
    {
        return [
            'lines' => ['required', 'array', 'min:1', 'max:50'],
            'lines.*.variantId' => ['required', 'integer', 'min:1'],
            'lines.*.quantity' => ['required', 'integer', 'min:1', 'max:999'],
            'lines.*.properties' => ['nullable', 'array', 'max:20'],
            'lines.*.properties.*' => ['nullable', 'string', 'max:500'],
            'address' => ['nullable', 'array'],
            'address.countryCode' => ['nullable', 'string', 'regex:/^[A-Z]{2}$/'],
            'address.provinceCode' => ['nullable', 'string', 'max:10'],
            'address.city' => ['nullable', 'string', 'max:100'],
            'address.zip' => ['nullable', 'string', 'max:20'],
            'email' => ['nullable', 'email', 'max:254'],
            'discountCode' => ['nullable', 'string', 'max:255'],
            'shippingRateHandle' => ['nullable', 'string', 'max:2000'],
        ];
    }

    // The checkout in the shape CheckoutPricing uses. The customer comes only
    // from Shopify's signed parameter (VerifyAppProxy), never from the body.
    public function checkout(): array
    {
        $data = $this->validated();
        return [
            'lines' => array_map(fn ($line) => [
                'variantId' => (int) $line['variantId'],
                'quantity' => (int) $line['quantity'],
                'properties' => array_filter($line['properties'] ?? [], fn ($v) => $v !== null),
            ], $data['lines']),
            'address' => $data['address'] ?? [],
            'email' => $data['email'] ?? null,
            'discountCode' => isset($data['discountCode']) ? trim($data['discountCode']) : null,
            'shippingRateHandle' => $data['shippingRateHandle'] ?? null,
            'customerId' => $this->attributes->get('customerId'),
        ];
    }

    // Line properties' names (Laravel's rules only check their values).
    public function withValidator($validator): void
    {
        $validator->after(function ($validator) {
            foreach ((array) $this->input('lines', []) as $i => $line) {
                foreach (array_keys((array) ($line['properties'] ?? [])) as $name) {
                    if (mb_strlen((string) $name) > 100) {
                        $validator->errors()->add("lines.$i.properties", 'A product option name is too long.');
                    }
                }
            }
        });
    }

    // Always answer in JSON (Laravel would redirect a request that didn't ask for JSON).
    protected function failedValidation(Validator $validator)
    {
        throw new HttpResponseException(response()->json(['code' => 'invalid', 'errors' => $validator->errors()], 422));
    }
}
