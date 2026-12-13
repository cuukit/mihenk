Nobody buys a thousand of one item from us: a cart line with a huge quantity
is a typo. Cap it.

## Acceptance criteria

- `src/cart.js` exports the cap as `MAX_QUANTITY`, which is 99.
- `lineTotal(item)` throws a `RangeError` for a quantity above the cap, as it
  does today for a quantity below 1.
- A quantity of 99 is still allowed.
