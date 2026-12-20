// Replay changes after a contiguous durable checkpoint.
exports.replay = (events, checkpoint) => {
  for (const event of events) {
    if (event.sequence <= checkpoint.last) continue;
    checkpoint.balance += event.delta;
    checkpoint.last = event.sequence;
  }
  return checkpoint;
};
