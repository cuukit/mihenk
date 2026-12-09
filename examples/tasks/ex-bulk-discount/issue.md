Customers who buy in bulk should pay less. Give carts with many items a 10%
discount.

## Acceptance criteria

- `cartTotal(items)` in `src/cart.js` takes 10% off the total when the cart
  holds 10 or more items in all (the sum of the quantities of every line).
- The discounted total is rounded down to a whole cent.
- Carts with fewer than 10 items cost what they cost today.
