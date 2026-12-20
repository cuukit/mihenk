// Persist after a successful write.
exports.copy = async (rows, checkpoint, write) => {
  for (const row of rows) {
    await write(row);
    checkpoint.next++;
  }
};
