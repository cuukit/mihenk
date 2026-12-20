const { decode } = require('./codec.cjs');
exports.collect = lines => lines.map(decode).filter(row => row !== null);
