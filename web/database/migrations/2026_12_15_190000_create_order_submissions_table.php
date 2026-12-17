<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

class CreateOrderSubmissionsTable extends Migration
{
    public function up(): void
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
            $table->timestamps();
            $table->unique(['shop', 'submission_id']);
            $table->unique(['shop', 'shopify_order_id']);
            $table->index(['shop', 'status', 'id']);
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('order_submissions');
    }
}
