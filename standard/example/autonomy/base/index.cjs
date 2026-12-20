// Dates are YYYY-MM-DD strings. The last day is included.
exports.active = (pass, day) => pass.start <= day && day <= pass.end;
