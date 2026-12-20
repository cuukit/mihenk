// A reading is { station: string, day: string, value: integer }.
exports.report = readings => readings.map(r => [r.station, r.value]);
