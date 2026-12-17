<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

// Orders now live in Shopify only; submissions are found by their Shopify tag.
class DropOrderSubmissionsTable extends Migration
{
    public function up(): void
    {
        Schema::dropIfExists('order_submissions');
    }

    public function down(): void
    {
        Schema::create('order_submissions', function (Blueprint $table) {
            $table->id();
            $table->string('shop');
            $table->uuid('submission_id');
            $table->string('created_by');
            $table->string('source');
            $table->string('status');
            $table->string('shopify_order_id')->nullable();
            $table->string('order_name')->nullable();
            $table->string('total')->nullable();
            $table->char('currency', 3);
            $table->string('draft_order_id')->nullable();
            $table->timestamps();
            $table->unique(['shop', 'submission_id']);
            $table->unique(['shop', 'shopify_order_id']);
            $table->index(['shop', 'status', 'id']);
        });
    }
}
