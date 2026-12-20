// Return cents to pay after the discount. Round the final price, half up.
exports.price = (cents, percent) => cents - Math.round(cents * percent / 100);
