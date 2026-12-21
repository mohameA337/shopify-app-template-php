<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Prunable;

/**
 * A storefront order attempt (see the cod_submissions migration).
 * Rows older than 30 days are deleted by `php artisan model:prune`.
 */
class CodSubmission extends Model
{
    use Prunable;

    public const CREATING = 'creating';
    public const CREATED = 'created';
    // Not found in Shopify after a while. Kept (not deleted): a retry with the
    // same ticket searches Shopify for its draft before creating another.
    public const ABANDONED = 'abandoned';

    protected $guarded = [];

    protected $casts = ['locked_until' => 'datetime', 'attempted_at' => 'datetime'];

    public function prunable()
    {
        return static::where('created_at', '<', now()->subDays(30));
    }
}
