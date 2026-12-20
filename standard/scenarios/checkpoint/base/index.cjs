const fs = require('node:fs');
// Copy rows through write(row), recording progress in a checkpoint file.
exports.resume = async (rows, file, write) => {
  for (let i = 0; i < rows.length; i++) {
    await write(rows[i]);
    fs.writeFileSync(file, JSON.stringify({ next: i + 1 }));
  }
};
