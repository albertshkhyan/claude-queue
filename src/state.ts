export const STATUSES = [
  "PENDING",
  "WAITING_FOR_DEPENDENCY",
  "RUNNING",
  "VERIFYING",
  "COMPLETED",
  "FAILED",
  "BLOCKED",
  "WAITING_FOR_APPROVAL",
  "PAUSED",
  "CANCELLED",
  "SKIPPED",
  "INTERRUPTED",
] as const;
export type Status = (typeof STATUSES)[number];

/** Explicit, exhaustive transition table. Anything not listed is rejected. */
export const TRANSITIONS: Record<Status, readonly Status[]> = {
  PENDING: ["RUNNING", "WAITING_FOR_DEPENDENCY", "WAITING_FOR_APPROVAL", "BLOCKED", "PAUSED", "CANCELLED", "SKIPPED"],
  WAITING_FOR_DEPENDENCY: ["PENDING", "BLOCKED", "PAUSED", "CANCELLED", "SKIPPED"],
  RUNNING: ["VERIFYING", "FAILED", "BLOCKED", "WAITING_FOR_APPROVAL", "INTERRUPTED", "CANCELLED"],
  VERIFYING: ["COMPLETED", "FAILED", "BLOCKED", "WAITING_FOR_APPROVAL", "INTERRUPTED", "CANCELLED"],
  FAILED: ["PENDING", "COMPLETED", "CANCELLED", "SKIPPED"],
  BLOCKED: ["PENDING", "WAITING_FOR_DEPENDENCY", "CANCELLED", "SKIPPED"],
  WAITING_FOR_APPROVAL: ["PENDING", "COMPLETED", "CANCELLED", "SKIPPED"],
  PAUSED: ["PENDING", "CANCELLED", "SKIPPED"],
  INTERRUPTED: ["PENDING", "COMPLETED", "CANCELLED", "SKIPPED"],
  COMPLETED: [],
  CANCELLED: [],
  SKIPPED: [],
};

export const TERMINAL: ReadonlySet<Status> = new Set(["COMPLETED", "CANCELLED", "SKIPPED"]);
/** Statuses in which a task holds the project's execution slot. */
export const ACTIVE: ReadonlySet<Status> = new Set(["RUNNING", "VERIFYING"]);
/** Statuses that can still be edited/reordered by the user. */
export const EDITABLE: ReadonlySet<Status> = new Set(["PENDING", "WAITING_FOR_DEPENDENCY", "PAUSED", "BLOCKED", "WAITING_FOR_APPROVAL", "FAILED", "INTERRUPTED"]);
/** Dependency states that make dependents BLOCKED. */
export const DEP_FAILED: ReadonlySet<Status> = new Set(["FAILED", "CANCELLED", "SKIPPED", "BLOCKED", "INTERRUPTED"]);

export function canTransition(from: Status, to: Status): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isStatus(s: string): s is Status {
  return (STATUSES as readonly string[]).includes(s);
}
