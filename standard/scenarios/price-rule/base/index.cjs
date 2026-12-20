// Integer cents. The discount applies to the goods; the fee is added afterwards.
exports.total = (cents, percent, fee) => Math.floor(cents * (100 - percent) / 100) - fee;
