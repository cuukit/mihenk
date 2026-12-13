The cart page needs the list of quantities a customer may pick for a line.

This needs the cap `MAX_QUANTITY` from the issue "Cap the quantity of a cart
line": use it, do not repeat the number.

## Acceptance criteria

- A new module `src/quantity.js` exports `quantityChoices()`, which returns
  every quantity a customer may pick for one cart line, from 1 up to
  `MAX_QUANTITY` of `src/cart.js`, smallest first.
