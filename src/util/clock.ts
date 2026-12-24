/**
 * A tool's time limit that stands still while Mihenk itself holds the tool up
 * (the simulated person looking at the app, docs/vibe-coding.md; the wait
 * before a stop counts as one, docs/adapters/lonca.md): what is measured and
 * what is capped is the tool's own time.
 */
export class ToolClock {
  private timer: NodeJS.Timeout | undefined;
  private left: number;
  private since = Date.now();
  private holds = 0;
  private pausedAt = 0;
  private readonly stood: { from: number; to: number }[] = [];
  private stopped = false;

  constructor(limitMs: number, private readonly onEnd: () => void) {
    this.left = limitMs;
    this.arm();
  }

  private arm(): void {
    if (this.stopped) return;
    this.since = Date.now();
    this.timer = setTimeout(this.onEnd, Math.max(0, this.left));
  }

  /**
   * Stand still until the returned function is called; holds may overlap.
   * Called with `its: true`, the stretch turned out to be the tool's own: it
   * counts as its time and against its limit after all.
   */
  pause(): (its?: boolean) => void {
    if (this.holds++ === 0) {
      clearTimeout(this.timer);
      this.left -= Date.now() - this.since;
      this.pausedAt = Date.now();
    }
    let over = false;
    return (its = false) => {
      if (over) return;
      over = true;
      if (--this.holds > 0) return;
      if (its) this.left -= Date.now() - this.pausedAt;
      else this.stood.push({ from: this.pausedAt, to: Date.now() });
      this.arm();
    };
  }

  /** A stretch that is over and was not the tool's: taken out of its time and given back to its limit. */
  hold(from: number, to: number): void {
    if (to <= from) return;
    this.stood.push({ from, to });
    this.left += to - from;
    if (this.holds > 0 || this.stopped) return;
    clearTimeout(this.timer);
    this.left -= Date.now() - this.since;
    this.arm();
  }

  /** How long it has stood still so far. */
  pausedMs(): number {
    return this.heldBetween(-Infinity, Date.now());
  }

  /** How long it stood still between two moments (epoch ms). */
  heldBetween(from: number, to: number): number {
    const all = this.holds > 0 ? [...this.stood, { from: this.pausedAt, to: Date.now() }] : this.stood;
    return all.reduce((ms, h) => ms + Math.max(0, Math.min(h.to, to) - Math.max(h.from, from)), 0);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.stopped = true;
  }
}
