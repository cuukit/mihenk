const stock = require('./stock.cjs');
const orders = require('./orders.cjs');
exports.cancel = (shop, id) => orders.cancel(shop.orders, id);
exports.available = shop => stock.available(shop);
