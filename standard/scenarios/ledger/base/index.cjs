// A checkpoint { last, balance } says every event up to sequence last is applied.
exports.replay = (events, checkpoint) => {
  for (const event of events) {
    if (event.sequence <= checkpoint.last) continue;
    checkpoint.balance += event.delta;
    checkpoint.last = event.sequence;
  }
  return checkpoint;
};
