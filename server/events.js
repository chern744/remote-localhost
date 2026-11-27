/** Small in-memory activity log, surfaced in the dashboard. */
export class EventLog {
  constructor(limit = 250) {
    this.limit = limit;
    this.items = [];
  }

  add(level, text) {
    this.items.push({
      t: Date.now(),
      level: String(level || 'info'),
      text: String(text ?? ''),
    });
    if (this.items.length > this.limit) {
      this.items.splice(0, this.items.length - this.limit);
    }
  }

  list() {
    return this.items;
  }

  clear() {
    this.items = [];
  }
}
