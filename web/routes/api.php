<?php

use App\Http\Controllers\CheckoutController;
use App\Http\Controllers\CheckoutSettingsController;
use Illuminate\Support\Facades\Route;

/*
|--------------------------------------------------------------------------
| API Routes
|--------------------------------------------------------------------------
|
| Loaded by the RouteServiceProvider with the "api" prefix and middleware group.
|
*/

Route::get('/', function () {
    return "Hello API";
});

// The storefront checkout, through Shopify's app proxy: store.com/apps/cod/*
// arrives here as /api/proxy/*. The shared "throttle:api" limit is removed:
// it counts by $request->ip(), which is Shopify's server, so every customer
// of every store would share one limit. Each route has its own limit per
// customer device instead (RouteServiceProvider).
Route::middleware('shopify.proxy')
    ->withoutMiddleware('throttle:api')
    ->prefix('proxy')
    ->group(function () {
        Route::get('/checkout', [CheckoutController::class, 'page']);
        Route::get('/config', [CheckoutController::class, 'config'])->middleware('throttle:cod-config');
        Route::get('/regions/{country}', [CheckoutController::class, 'regions'])->middleware('throttle:cod-config')->where('country', '[A-Z]{2}');
        Route::post('/quote', [CheckoutController::class, 'quote'])->middleware('throttle:cod-quote');
        Route::post('/orders', [CheckoutController::class, 'place'])->middleware('throttle:cod-order');
        Route::get('/orders/{submissionId}', [CheckoutController::class, 'status'])->middleware('throttle:cod-status');
    });

// The admin's "Checkout settings" page (staff logged into this store's admin).
Route::middleware('shopify.auth')->group(function () {
    Route::get('/checkout-settings', [CheckoutSettingsController::class, 'show']);
    Route::put('/checkout-settings', [CheckoutSettingsController::class, 'update']);
});
