<?php

namespace App\Lib\Checkout;

// A request's claim on a ticket expired and another request took it over:
// this request stops and leaves the ticket to the other (see CheckoutOrders).
class LostClaim extends \RuntimeException
{
}
