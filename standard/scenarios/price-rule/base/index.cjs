// Integer amounts. Discounts are applied before the fixed fee.
exports.total = (cents, percent, fee) => Math.floor(cents * (100 - percent) / 100) - fee;
