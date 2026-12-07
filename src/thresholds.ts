import type { Status } from "./types";

// Starting bands from the roadmap. Avinash should tune these on validation data.
export const AMBER_BELOW = Number(process.env.AMBER_BELOW ?? 50);
export const RED_BELOW = Number(process.env.RED_BELOW ?? 20);

export function statusFromRul(rul: number | null): Status {
  if (rul === null) return "calibrating";
  if (rul < RED_BELOW) return "red";
  if (rul < AMBER_BELOW) return "amber";
  return "green";
}
