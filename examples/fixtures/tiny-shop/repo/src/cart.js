/**
 * A cart item: { sku: string, unitPrice: number (cents), quantity: number }.
 */

export function lineTotal(item) {
  if (!Number.isInteger(item.unitPrice) || item.unitPrice < 0) {
    throw new RangeError(`bad unit price for ${item.sku}`);
  }
  if (!Number.isInteger(item.quantity) || item.quantity < 1) {
    throw new RangeError(`bad quantity for ${item.sku}`);
  }
  return item.unitPrice * item.quantity;
}

/** The cart's total in cents. */
export function cartTotal(items) {
  return items.reduce((sum, item) => sum + lineTotal(item), 0);
}
