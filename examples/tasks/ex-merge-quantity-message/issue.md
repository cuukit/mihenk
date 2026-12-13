When `lineTotal` refuses a quantity, its error says only which item: the
support team cannot tell what the customer typed.

## Acceptance criteria

- The `RangeError` that `lineTotal(item)` in `src/cart.js` throws for a bad
  quantity names the quantity given and the item, as `bad quantity 0 for abc`
  for a quantity of 0 on the item with sku `abc`.
- It is still a `RangeError`.
