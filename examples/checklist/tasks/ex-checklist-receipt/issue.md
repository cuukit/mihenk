The new receipt page needs a few helpers in the cart and price modules. All
of them are needed before the page can ship.

## Requirements

1. Add `itemCount(items)` to `src/cart.js`: the number of items in the cart,
   that is the sum of the quantities of every line. An empty cart holds 0.
2. `lineTotal(item)` in `src/cart.js` refuses a line of more than 99 of one
   item with a `RangeError`, as it already does for a bad quantity. 99 is
   still accepted.
3. `cartTotal(items, options)` in `src/cart.js` takes an optional
   `{ shipping }`: a fee in whole cents added to the total. Without it the
   total is what it is today. A negative or fractional fee is a
   `RangeError`.
4. `formatPrice(cents)` in `src/format.js` groups the dollars by thousands
   with commas: `123456` is `"$1,234.56"`, `-100000` is `"-$1,000.00"`.
   Amounts under a thousand dollars look as they do today.
5. Add `parsePrice(text)` to `src/format.js`: it reads a price as
   `formatPrice` writes it back into cents (`"$12.34"` is `1234`,
   `"$1,234.56"` is `123456`). Anything else, such as `"12.34"` or
   `"$12.3"`, is a `RangeError`.
