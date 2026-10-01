/** A monotonic event clock. Loading/rendering never changes its pace. */
export class ReplayClock {
  private position: number;
  private updatedAt: number;

  constructor(
    start: number,
    readonly end: number,
    private speed: number,
    now: number,
  ) {
    this.position = start;
    this.updatedAt = now;
  }

  target(now: number): number {
    this.position = Math.min(
      this.end,
      this.position + ((now - this.updatedAt) * this.speed) / 1000,
    );
    this.updatedAt = now;
    return Math.floor(this.position);
  }

  setSpeed(speed: number, now: number): void {
    // Account for elapsed time at the old rate before applying the new rate.
    this.target(now);
    this.speed = speed;
  }
}
