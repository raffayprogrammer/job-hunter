/** Pacing: uneven, human-length pauses between page loads. Nothing here touches a browser. */

export const rand = (min: number, max: number): number => min + Math.random() * (max - min);
export const randInt = (min: number, max: number): number => Math.floor(rand(min, max + 1));
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Biased toward the short end with the occasional long pause. */
export function jitteredDelayMs(minSec: number, maxSec: number): number {
  const skewed = Math.pow(Math.random(), 1.7);
  return Math.round((minSec + skewed * (maxSec - minSec)) * 1000);
}
