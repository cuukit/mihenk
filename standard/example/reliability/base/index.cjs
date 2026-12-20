// Events are { id: string, change: integer }. A delivery can repeat.
exports.balance = events => events.reduce((sum, event) => sum + event.change, 0);
