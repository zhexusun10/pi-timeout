import { randomInt } from "node:crypto";

const DIGITS = 6;
const MIN = 10 ** (DIGITS - 1);
const LIMIT = 10 ** DIGITS;
export const JOB_ID_PATTERN = `^[1-9][0-9]{${DIGITS - 1}}$`;
const current = new RegExp(JOB_ID_PATTERN);
const legacy = /^[a-f0-9]{16}$/; // Older receipts used the random log suffix.

export function jobId(details: unknown): string | undefined {
  if (!details || typeof details !== "object" || !("jobId" in details)) return;
  const id = details.jobId;
  if (typeof id === "string" && (current.test(id) || legacy.test(id))) return id;
}

/** Session-scoped handles outlive processes: a receipt or queued notice can still refer to one. */
export class BackgroundJobIds {
  private readonly used = new Map<string, "starting" | "issued">();
  private readonly draw: (min: number, limit: number) => number;

  constructor(draw: (min: number, limit: number) => number = randomInt) {
    this.draw = draw;
  }

  remember(id: string) {
    if (current.test(id)) this.used.set(id, "issued");
  }

  reserve(): string {
    if (this.used.size >= LIMIT - MIN) throw new Error("No background job IDs available in this session");
    // Retry random collisions, then probe from the last draw so a repeated draw cannot block Pi.
    let candidate = this.draw(MIN, LIMIT);
    for (let retries = 0; this.used.has(String(candidate)); retries++) {
      if (retries < 8) candidate = this.draw(MIN, LIMIT);
      else candidate = candidate + 1 === LIMIT ? MIN : candidate + 1;
    }
    const id = String(candidate);
    this.used.set(id, "starting");
    return id;
  }

  releaseUnpublished(id: string) {
    if (this.used.get(id) === "starting") this.used.delete(id);
  }
}
