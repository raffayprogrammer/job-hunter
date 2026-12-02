/**
 * Session classification. Distinguishes logged_out from challenge from
 * blocked, because the response differs: sign in again, solve a challenge by
 * hand, or stop. A challenge is never bypassed.
 */
import type { Page } from 'puppeteer-core';
import { LOGGED_IN_MARKERS, LOGGED_OUT_MARKERS, RATE_LIMIT_PATTERNS, CAPTCHA_PATTERNS, CAPTCHA_SELECTORS } from './locators/known';
import { isPresent, pageTextMatches, anyVisibleSelectorPresent } from './locators/resolver';
import { LinkedInBlockedError, type SessionState } from './types';

/** Throws on a wall so callers stop rather than retrying into a restriction. */
export async function assertNoBarrier(page: Page, where: string): Promise<void> {
  const state = await classifyBarrier(page);
  if (state) throw new LinkedInBlockedError(`${state.detail} (${where})`, state);
}

export async function classifyBarrier(
  page: Page
): Promise<Extract<SessionState, { state: 'challenge' | 'blocked' | 'logged_out' }> | null> {
  if (await anyVisibleSelectorPresent(page, CAPTCHA_SELECTORS)) {
    return { state: 'challenge', detail: 'A security verification is on screen.' };
  }
  if (await pageTextMatches(page, CAPTCHA_PATTERNS)) {
    return { state: 'challenge', detail: 'LinkedIn is asking for a security check.' };
  }
  if (await pageTextMatches(page, RATE_LIMIT_PATTERNS)) {
    return { state: 'blocked', detail: 'LinkedIn is showing a rate-limit or restriction notice.' };
  }
  if (await isPresent(page, LOGGED_OUT_MARKERS)) {
    return { state: 'logged_out', detail: 'LinkedIn served the guest sign-in wall.' };
  }
  const url = page.url();
  if (/linkedin\.com\/(checkpoint|authwall)/.test(url)) {
    return { state: 'challenge', detail: `LinkedIn redirected to ${url}.` };
  }
  return null;
}

export async function checkSession(page: Page): Promise<SessionState> {
  try {
    await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded' });
    // On a slow connection the feed can take well over 2.5s to draw its
    // header; keep looking for up to 20s before calling the page unknown.
    const deadline = Date.now() + 20_000;
    do {
      await new Promise((r) => setTimeout(r, 2500));
      const barrier = await classifyBarrier(page);
      if (barrier) return barrier;
      if (await isPresent(page, LOGGED_IN_MARKERS)) return { state: 'ok' };
    } while (Date.now() < deadline);

    const url = page.url();
    if (/\/(login|uas|signup)\b/.test(url)) return { state: 'logged_out', detail: `Redirected to ${url}` };
    return { state: 'error', detail: `Could not classify the page at ${url}` };
  } catch (e: any) {
    return { state: 'error', detail: e.message };
  }
}

/** One-time interactive sign-in. You do the typing, 2FA included. */
export async function waitForLogin(page: Page, timeoutMs = 10 * 60_000): Promise<SessionState> {
  await page.goto('https://www.linkedin.com/login', { waitUntil: 'domcontentloaded' });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    if (await isPresent(page, LOGGED_IN_MARKERS)) return { state: 'ok' };
  }
  return { state: 'error', detail: 'Timed out waiting for sign-in.' };
}
