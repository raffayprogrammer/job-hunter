/**
 * Settings for the LinkedIn runner. What jobs to look for comes from
 * ../profile.json (see profile.ts); this file only holds how the browser runs.
 * Optional overrides go in linkedin-runner/.env (copy .env.example).
 */
import * as dotenv from 'dotenv';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(ROOT, '.env') });

function optional(key: string, fallback = ''): string {
  const v = process.env[key];
  return v === undefined || v.trim() === '' ? fallback : v.trim();
}

function num(key: string, fallback: number): number {
  const v = process.env[key];
  if (v === undefined || v.trim() === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`env var ${key} must be a number, got "${v}"`);
  return n;
}

function bool(key: string, fallback: boolean): boolean {
  const v = process.env[key];
  if (v === undefined || v.trim() === '') return fallback;
  return /^(1|true|yes|on)$/i.test(v.trim());
}

export const config = {
  root: ROOT,
  /** The project folder that holds profile.json, data/ and daily/. */
  projectRoot: path.resolve(ROOT, '..'),
  browser: {
    chromeExecutablePath: optional('CHROME_EXECUTABLE_PATH'),
    debugPort: num('CHROME_DEBUG_PORT', 9333),
    profileDir: path.resolve(ROOT, optional('BROWSER_PROFILE_DIR', './browser-profile')),
    headless: bool('HEADLESS', false),
  },
};
