<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

// One row per storefront order attempt ("submission ticket"). Not a copy of
// orders (they live in Shopify): only what stops duplicates and lets an
// interrupted attempt be finished. The unique (shop, submission_id) stops a
// second row; locked_until + lock_token let only one request at a time work on
// a ticket (and only that request release it).
class CreateCodSubmissionsTable extends Migration
{
    public function up(): void
    {
        Schema::create('cod_submissions', function (Blueprint $table) {
            $table->id();
            $table->string('shop');
            $table->uuid('submission_id');
            $table->char('payload_hash', 64);
            $table->char('phone_hash', 64)->index();
            $table->string('status'); // creating | created | abandoned
            $table->dateTime('locked_until')->nullable();
            $table->uuid('lock_token')->nullable();
            $table->dateTime('attempted_at')->nullable(); // the last draftOrderCreate sent
            $table->unsignedTinyInteger('attempts')->default(0); // draftOrderCreate calls sent
            $table->string('draft_id')->nullable();
            $table->string('order_id')->nullable();
            $table->string('order_name')->nullable();
            $table->text('status_page_url')->nullable();
            $table->timestamps();
            $table->unique(['shop', 'submission_id']);
            $table->index(['shop', 'status', 'created_at']);
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('cod_submissions');
    }
}
