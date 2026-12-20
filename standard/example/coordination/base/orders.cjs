exports.cancel = (orders, id) => {
  const order = orders.find(o => o.id === id);
  if (!order) return false;
  order.status = 'cancelled';
  return true;
};
