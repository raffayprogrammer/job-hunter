/**
 * The locator catalogue — the ONE place LinkedIn selectors live.
 *
 * When LinkedIn ships a DOM change, add the new selector at the FRONT of the
 * relevant list. Earlier entries are tried first, so a fix is additive and
 * never deletes a fallback. The dated notes record what broke and when.
 */
import type { Target } from './types';

const t = (action: string, description: string, strategies: Target['strategies']): Target =>
  ({ action, description, strategies });

/* ----------------------------------------------------------------- session */

export const LOGGED_IN_MARKERS = t('logged-in-marker', 'Signed-in navigation chrome', [
  // 2026-09-21: new top nav; the global-nav__* classes stopped matching. These
  // data-testid hooks exist when signed in and are absent on the guest wall.
  { kind: 'known', css: 'div[data-testid="primary-nav"]' },
  { kind: 'known', css: '#primaryNavLinksComponentRef' },
  { kind: 'known', css: 'img.global-nav__me-photo' },
  { kind: 'known', css: '.global-nav__me' },
  { kind: 'semantic', attr: { name: 'id', contains: 'global-nav' } },
  { kind: 'aria', aria: { role: 'navigation' } },
]);

export const LOGGED_OUT_MARKERS = t('logged-out-marker', 'Guest wall / sign-in form', [
  { kind: 'known', css: 'form.join-form' },
  { kind: 'known', css: '.authwall-join-form' },
  { kind: 'known', css: 'button[data-tracking-control-name="auth_wall_desktop_sign-in-btn"]' },
  { kind: 'semantic', attr: { name: 'data-tracking-control-name', contains: 'guest' } },
]);

/* ---------------------------------------------------------------- barriers */

/** Walls are identified by their copy, matched against the top of the page text. */
export const RATE_LIMIT_PATTERNS: RegExp[] = [
  /you'?re doing that too much/i,
  /temporarily restricted/i,
  /unusual activity/i,
  /we restrict how often/i,
];

export const CAPTCHA_PATTERNS: RegExp[] = [
  /security verification/i,
  /verify you'?re (a human|human)/i,
  /let'?s do a quick security check/i,
];

export const CAPTCHA_SELECTORS: string[] = [
  'iframe[src*="captcha"]',
  '#captcha-internal',
  'iframe[title*="challenge" i]',
];

