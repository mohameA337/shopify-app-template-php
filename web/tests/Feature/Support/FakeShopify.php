<?php

namespace Tests\Feature\Support;

use Illuminate\Http\Client\Request;
use Illuminate\Support\Facades\Http;

/**
 * A pretend Shopify Admin API for the checkout tests. Each operation answers
 * from a property the test can change; every call is recorded by name.
 * Set $failNext['draftOrderCreate'] = 'unreachable' | 'busy' | 'lost' to make
 * the next call to an operation fail ('lost': Shopify does it, the answer is lost).
 */
class FakeShopify
{
    public array $store;
    public array $calc;
    public array $calcUserErrors = [];
    public array $createUserErrors = [];
    public array $completeUserErrors = [];
    public bool $completeWorks = true;
    public bool $readyAfterCreate = true;
    public array $drafts = [];       // id => ['tags' => [...], 'order' => null|array, 'ready' => bool]
    public array $failNext = [];
    public array $calls = [];
    public array $inputs = [];      // operation => last input/variables
    public bool $sourceFieldExists = true;
    public array $metafieldUserErrors = [];
    public ?string $createTotal = null;   // the new draft's total, when it differs from the calculation
    public bool $deleteFails = false;     // draftOrderDelete answers without deleting
    public array $onCall = [];            // operation => fn(FakeShopify) run before answering
    private int $nextDraft = 1;
    private int $nextOrder = 1001;

    public function __construct(private string $api)
    {
        $this->store = [
            'shop' => ['currencyCode' => 'EGP', 'shipsToCountries' => ['CA', 'EG'], 'billingAddress' => ['countryCodeV2' => 'EG']],
            'paymentTermsTemplates' => [['id' => 'gid://shopify/PaymentTermsTemplate/7', 'paymentTermsType' => 'FULFILLMENT']],
            'currentAppInstallation' => ['settings' => null],
        ];
        $this->calc = self::calculated();
    }

    // The snowboard to Giza, as the real store priced it.
    public static function calculated(array $override = []): array
    {
        return array_replace_recursive([
            'currencyCode' => 'EGP', 'taxesIncluded' => false, 'discountCodes' => [],
            'lineItems' => [[
                'name' => 'The Collection Snowboard: Liquid', 'quantity' => 1, 'requiresShipping' => true,
                'originalUnitPriceSet' => ['shopMoney' => ['amount' => '749.95']],
                'originalTotalSet' => ['shopMoney' => ['amount' => '749.95']],
                'variant' => ['id' => 'gid://shopify/ProductVariant/4455', 'inventoryQuantity' => 10, 'inventoryPolicy' => 'DENY',
                    'inventoryItem' => ['tracked' => true],
                    'product' => ['status' => 'ACTIVE', 'publishedAt' => '2026-12-14T10:16:06Z', 'isGiftCard' => false]],
            ]],
            'platformDiscounts' => [],
            'availableShippingRates' => [
                ['handle' => 'rate-standard', 'title' => 'قياسي', 'price' => ['amount' => '118.0']],
                ['handle' => 'rate-fast', 'title' => 'fast', 'price' => ['amount' => '250.0']],
            ],
            'totalLineItemsPriceSet' => ['shopMoney' => ['amount' => '749.95']],
            'totalShippingPriceSet' => ['shopMoney' => ['amount' => '0.0']],
            'totalTaxSet' => ['shopMoney' => ['amount' => '0.0']],
            'totalPriceSet' => ['shopMoney' => ['amount' => '749.95']],
            'warnings' => [],
        ], $override);
    }

    // Shopify's public address service: a country's region codes.
    public array $zones = ['EG' => ['C', 'GZ', 'ALX'], 'CA' => ['ON', 'QC'], 'FR' => []];
    public bool $atlasDown = false;

    public function install(): self
    {
        Http::fake([
            $this->api => fn (Request $request) => $this->answer($request),
            'https://atlas.shopifysvc.com/*' => fn (Request $request) => $this->atlasDown ? Http::response('down', 503) : Http::response(['data' => ['country' => [
                'labels' => ['zone' => 'Governorate'], 'formatting' => ['edit' => '{city}{province}{zip}'],
                'zones' => array_map(fn ($code) => ['code' => $code, 'name' => "Region $code"], $this->zones[json_decode($request->body(), true)['variables']['country']] ?? []),
            ]]]),
        ]);
        return $this;
    }

    public function count(string $operation): int
    {
        return count(array_filter($this->calls, fn ($c) => $c === $operation));
    }

    private function answer(Request $request)
    {
        $body = json_decode($request->body(), true);
        $query = $body['query'];
        $vars = $body['variables'] ?? [];
        $op = $this->operation($query);
        $this->calls[] = $op;
        $this->inputs[$op] = $vars;
        if (isset($this->onCall[$op])) {
            ($this->onCall[$op])($this);
        }

        if ($failure = $this->failNext[$op] ?? null) {
            unset($this->failNext[$op]);
            if ($failure === 'lost') {
                $this->data($op, $vars);
            }
            return $failure === 'busy'
                ? Http::response(['errors' => [['message' => 'Throttled', 'extensions' => ['code' => 'THROTTLED']]]])
                : Http::response('Bad gateway', 502);
        }
        return Http::response(['data' => $this->data($op, $vars)]);
    }

    // Like Shopify's calculator: a valid chosen rate adds its price to the total.
    private function priced(array $input): array
    {
        $calc = $this->calc;
        $handle = $input['shippingLine']['shippingRateHandle'] ?? null;
        $rate = collect($calc['availableShippingRates'])->firstWhere('handle', $handle);
        if ($rate) {
            $calc['totalShippingPriceSet']['shopMoney']['amount'] = $rate['price']['amount'];
            $calc['totalPriceSet']['shopMoney']['amount'] = (string) ((float) $calc['totalPriceSet']['shopMoney']['amount'] + (float) $rate['price']['amount']);
        }
        return $calc;
    }

    private function operation(string $query): string
    {
        if (str_contains($query, 'currentAppInstallation { id }')) {
            return 'installation';
        }
        foreach (['paymentTermsDelete', 'draftOrderCalculate', 'draftOrderCreate', 'draftOrderComplete', 'draftOrderDelete', 'draftOrders(',
            'metafieldDefinitionCreate', 'metafieldDefinition(', 'metafieldsSet', 'tagsRemove', 'paymentTermsTemplates', 'customer('] as $op) {
            if (str_contains($query, $op)) {
                return rtrim($op, '(');
            }
        }
        return str_contains($query, 'ready order { id }') ? 'draftReady' : 'draftOrder';
    }

    private function data(string $op, array $vars): array
    {
        switch ($op) {
            case 'paymentTermsTemplates':
                return $this->store;
            case 'draftOrderCalculate':
                $calc = $this->priced($vars['input']);
                return ['draftOrderCalculate' => $this->calcUserErrors
                    ? ['calculatedDraftOrder' => null, 'userErrors' => $this->calcUserErrors]
                    : ['calculatedDraftOrder' => $calc, 'userErrors' => []]];
            case 'draftOrderCreate':
                if ($this->createUserErrors) {
                    return ['draftOrderCreate' => ['draftOrder' => null, 'userErrors' => $this->createUserErrors]];
                }
                $id = 'gid://shopify/DraftOrder/'.$this->nextDraft++;
                $this->drafts[$id] = ['id' => $id, 'tags' => $vars['input']['tags'], 'order' => null, 'ready' => $this->readyAfterCreate];
                $total = $this->createTotal ?? $this->priced($vars['input'])['totalPriceSet']['shopMoney']['amount'];
                return ['draftOrderCreate' => ['draftOrder' => ['id' => $id, 'totalPriceSet' => ['shopMoney' => ['amount' => $total]]], 'userErrors' => []]];
            case 'draftReady':
                $d = $this->drafts[$vars['id']] ?? null;
                return ['draftOrder' => $d ? ['ready' => $d['ready'], 'order' => $d['order'] ? ['id' => $d['order']['id']] : null] : null];
            case 'draftOrder':
                return ['draftOrder' => $this->drafts[$vars['id']] ?? null];
            case 'draftOrders':
                preg_match("/tag:'([^']+)'/", $vars['query'], $m);
                return ['draftOrders' => ['nodes' => array_values(array_filter($this->drafts, fn ($d) => in_array($m[1] ?? '', $d['tags'], true)))]];
            case 'draftOrderComplete':
                $d = &$this->drafts[$vars['id']];
                if (!$d['order'] && $this->completeWorks && $d['ready']) {
                    $n = $this->nextOrder++;
                    $d['order'] = ['id' => "gid://shopify/Order/$n", 'name' => "#$n", 'statusPageUrl' => "https://shop/orders/$n",
                        'paymentTerms' => ['id' => "gid://shopify/PaymentTerms/$n"]];
                }
                return ['draftOrderComplete' => $d['order']
                    ? ['draftOrder' => ['order' => $d['order']], 'userErrors' => []]
                    : ['draftOrder' => null, 'userErrors' => $this->completeUserErrors ?: [['message' => 'Not completed']]]];
            case 'draftOrderDelete':
                if ($this->deleteFails) {
                    return ['draftOrderDelete' => ['deletedId' => null, 'userErrors' => [['message' => 'Could not delete']]]];
                }
                unset($this->drafts[$vars['id']]);
                return ['draftOrderDelete' => ['deletedId' => $vars['id'], 'userErrors' => []]];
            case 'metafieldDefinition':
                return ['metafieldDefinition' => $this->sourceFieldExists ? ['id' => 'def', 'capabilities' => ['adminFilterable' => ['enabled' => true]]] : null];
            case 'metafieldDefinitionCreate':
                $this->sourceFieldExists = true;
                return ['metafieldDefinitionCreate' => ['createdDefinition' => ['id' => 'def'], 'userErrors' => []]];
            case 'installation':
                return ['currentAppInstallation' => ['id' => 'gid://shopify/AppInstallation/1']];
            case 'metafieldsSet':
                if ($this->metafieldUserErrors) {
                    return ['metafieldsSet' => ['metafields' => null, 'userErrors' => $this->metafieldUserErrors]];
                }
                $set = $vars['metafields'][0];
                if ($set['key'] === 'checkout') { // the app's checkout settings, read back by the store query
                    $this->store['currentAppInstallation']['settings'] = ['jsonValue' => json_decode($set['value'], true)];
                }
                return ['metafieldsSet' => ['metafields' => [['id' => 'mf']], 'userErrors' => []]];
            case 'paymentTermsDelete':
                foreach ($this->drafts as &$draft) {
                    if (($draft['order']['paymentTerms']['id'] ?? null) === $vars['id']) {
                        $draft['order']['paymentTerms'] = null;
                    }
                }
                return ['paymentTermsDelete' => ['deletedId' => $vars['id'], 'userErrors' => []]];
            case 'tagsRemove':
                return ['tagsRemove' => ['userErrors' => []]];
        }
        return [];
    }
}
