const fs = require('node:fs');
exports.resume = async (rows, path, write) => {
  for (let i = 0; i < rows.length; i++) {
    await write(rows[i]);
    fs.writeFileSync(path, JSON.stringify({ next: i + 1 }));
  }
};
