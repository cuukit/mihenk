// One record per line: key|value.
exports.decode = line => {
  const fields = line.split('|');
  if (fields.length !== 2) return null;
  return { key: fields[0], value: fields[1] };
};
