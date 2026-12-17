<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

class AddDraftOrderIdToOrderSubmissions extends Migration
{
    public function up(): void
    {
        Schema::table('order_submissions', function (Blueprint $table) {
            $table->string('draft_order_id')->nullable();
        });
    }

    public function down(): void
    {
        Schema::table('order_submissions', function (Blueprint $table) {
            $table->dropColumn('draft_order_id');
        });
    }
}
