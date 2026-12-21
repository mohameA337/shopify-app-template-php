<?php

namespace App\Http\Requests;

/**
 * The order the storefront asks to place: the quote's fields plus contact,
 * the full address, the submission ticket and the total the customer saw.
 * Phone numbers are cleaned first (Arabic digits, spaces, local formats).
 */
class PlaceOrderRequest extends QuoteRequest
{
    private const PHONE = 'regex:/^\+\d{8,15}$/';
    private const MIN_SECONDS = 3;

    protected function prepareForValidation(): void
    {
        $country = $this->input('address.countryCode');
        $this->merge([
            'contact' => ['phone' => self::phone($this->input('contact.phone'), $country)] + (array) $this->input('contact', []),
            'address' => ['phone' => self::phone($this->input('address.phone'), $country)] + (array) $this->input('address', []),
        ]);
    }

    public function rules(): array
    {
        return array_merge(parent::rules(), [
            'submissionId' => ['required', 'uuid'],
            'expectedTotal' => ['required', 'numeric', 'min:0'],
            'contact' => ['required', 'array'],
            'contact.phone' => ['required', 'string', self::PHONE],
            'contact.email' => ['nullable', 'email', 'max:254'],
            'address' => ['required', 'array'],
            'address.countryCode' => ['required', 'string', 'regex:/^[A-Z]{2}$/'],
            'address.firstName' => ['required', 'string', 'max:50'],
            'address.lastName' => ['nullable', 'string', 'max:50'],
            'address.company' => ['nullable', 'string', 'max:255'],
            'address.address1' => ['required', 'string', 'max:255'],
            'address.address2' => ['nullable', 'string', 'max:255'],
            'address.city' => ['required', 'string', 'max:100'],
            'address.phone' => ['nullable', 'string', self::PHONE],
            'note' => ['nullable', 'string', 'max:500'],
            // Bot traps: a hidden field people never fill in, and how long the
            // form has been open (milliseconds, measured by the browser itself,
            // so a wrong phone clock doesn't matter). People take more than 3 s.
            'website' => ['nullable', 'max:0'],
            'elapsedMs' => ['required', 'integer', 'min:'.(self::MIN_SECONDS * 1000)],
        ]);
    }

    public function messages(): array
    {
        return ['contact.phone.regex' => 'Enter a valid phone number, with the country code if it isn’t local.',
            'address.phone.regex' => 'Enter a valid phone number, with the country code if it isn’t local.',
            'website.max' => 'Something went wrong. Please try again.',
            'elapsedMs.min' => 'Please check your order and try again.'];
    }

    public function checkout(): array
    {
        $data = $this->validated();
        $checkout = parent::checkout();
        $checkout['contact'] = ['phone' => $data['contact']['phone'], 'email' => $data['contact']['email'] ?? null];
        $checkout['email'] = $checkout['contact']['email'];
        $checkout['note'] = $data['note'] ?? null;
        return $checkout;
    }

    // "٠١٠ 0123-4567" in Egypt → "+201001234567"; "00 1 416…" → "+1416…".
    // Numbers in a local format are completed for Egypt (01…) and Canada/US
    // (10 digits). Anything else must include its country code.
    public static function phone($value, ?string $country): ?string
    {
        if (!is_string($value) || trim($value) === '') {
            return null;
        }
        $digits = strtr($value, array_combine(
            ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩', '۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'],
            ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
        ));
        $phone = preg_replace('/[\s().\-\x{200e}\x{200f}]/u', '', $digits);
        if (str_starts_with($phone, '00')) {
            $phone = '+'.substr($phone, 2);
        }
        if (preg_match('/^\+200(1\d{9})$/', $phone, $m)) {
            $phone = '+20'.$m[1]; // "+20 0100…": the country code typed before the local 0
        } elseif ($country === 'EG' && preg_match('/^01\d{9}$/', $phone)) {
            $phone = '+2'.$phone;
        } elseif (in_array($country, ['CA', 'US'], true) && preg_match('/^\d{10}$/', $phone)) {
            $phone = '+1'.$phone;
        }
        return $phone;
    }
}
