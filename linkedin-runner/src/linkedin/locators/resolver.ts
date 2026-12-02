/**
 * Walks a Target's strategies from most stable to least and reports which tier
 * resolved it. Handles are resolved at the point of use and never held across
 * a navigation — they go stale the moment LinkedIn re-renders.
 */
import type { ElementHandle, Page } from 'puppeteer-core';
import { TIER_ORDER, type Resolved, type Strategy, type StrategyKind, type Target } from './types';

export type Scope = Page | ElementHandle<Element>;

/**
 * Which tier resolved each target during this process's life. Logged at the
 * end of every tick: a target that keeps landing off tier 1, or missing, is
 * the selector that needs updating next.
 */
const stats = new Map<string, Record<string, number>>();

function record(action: string, outcome: StrategyKind | 'miss'): void {
  const s = stats.get(action) ?? {};
  s[outcome] = (s[outcome] ?? 0) + 1;
  stats.set(action, s);
}

export function locatorStats(): Record<string, Record<string, number>> {
  return Object.fromEntries(stats);
}

export function resetLocatorStats(): void {
  stats.clear();
}

export function toSelector(s: Strategy): string {
  if ('css' in s) return s.css;
  if ('attr' in s) return `[${s.attr.name}*="${s.attr.contains}"]`;
  if ('xpath' in s) return `::-p-xpath(${s.xpath})`;
  if ('aria' in s) {
    const parts: string[] = [];
    if (s.aria.name) parts.push(`[name="${s.aria.name}"]`);
    if (s.aria.role) parts.push(`[role="${s.aria.role}"]`);
    return `::-p-aria(${parts.join('') || ' '})`;
  }
  return '';
}

async function tryOne(scope: Scope, selector: string): Promise<ElementHandle<Element> | null> {
  if (!selector) return null;
  try {
    return (await scope.$(selector)) as ElementHandle<Element> | null;
  } catch {
    return null; // a selector LinkedIn no longer supports, or malformed XPath
  }
}

async function isUsable(handle: ElementHandle<Element> | null): Promise<boolean> {
  if (!handle) return false;
  try {
    return await handle.isVisible();
  } catch {
    return false;
  }
}

export async function resolve(
  scope: Scope,
  target: Target,
  opts: { requireVisible?: boolean; recordMetrics?: boolean } = {}
): Promise<Resolved<ElementHandle<Element>> | null> {
  const requireVisible = opts.requireVisible ?? true;
  const metrics = opts.recordMetrics ?? true;

  for (const tier of TIER_ORDER) {
    for (const strategy of target.strategies.filter((s) => s.kind === tier)) {
      const selector = toSelector(strategy);
      const handle = await tryOne(scope, selector);
      if (handle && (!requireVisible || (await isUsable(handle)))) {
        if (metrics) record(target.action, tier);
        return { handle, strategy: tier, used: selector };
      }
      await handle?.dispose().catch(() => undefined);
    }
  }
  if (metrics) record(target.action, 'miss');
  return null;
}

export async function resolveAll(scope: Scope, target: Target): Promise<ElementHandle<Element>[]> {
  for (const tier of TIER_ORDER) {
    for (const strategy of target.strategies.filter((s) => s.kind === tier)) {
      const selector = toSelector(strategy);
      if (!selector) continue;
      try {
        const handles = (await scope.$$(selector)) as ElementHandle<Element>[];
        if (handles.length) {
          record(target.action, tier);
          return handles;
        }
      } catch {
        continue;
      }
    }
  }
  record(target.action, 'miss');
  return [];
}

export async function isPresent(scope: Scope, target: Target): Promise<boolean> {
  const found = await resolve(scope, target, { requireVisible: false, recordMetrics: false });
  if (!found) return false;
  await found.handle.dispose().catch(() => undefined);
  return true;
}

export async function textOf(scope: Scope, target: Target): Promise<string> {
  const found = await resolve(scope, target, { requireVisible: false, recordMetrics: false });
  if (!found) return '';
  try {
    return ((await found.handle.evaluate((el) => (el as HTMLElement).innerText ?? el.textContent ?? '')) ?? '').trim();
  } catch {
    return '';
  } finally {
    await found.handle.dispose().catch(() => undefined);
  }
}

/**
 * Barrier probes by page text. Only the top of the page — these walls are
 * banners, and scanning a long feed for "unusual activity" matches post copy.
 */
export async function pageTextMatches(page: Page, patterns: RegExp[]): Promise<RegExp | null> {
  let text = '';
  try {
    text = await page.evaluate(() => document.body?.innerText ?? '');
  } catch {
    return null;
  }
  const head = text.slice(0, 4000);
  return patterns.find((re) => re.test(head)) ?? null;
}

/** Selectors valid inside document.querySelector (not Puppeteer's ::-p-*). */
export function plainSelectors(target: Target): string[] {
  return target.strategies.map(toSelector).filter((sel) => sel && !sel.startsWith('::-p-'));
}

/** A real challenge is visible; hidden frames during load are not one. */
export async function anyVisibleSelectorPresent(page: Page, selectors: string[]): Promise<boolean> {
  for (const sel of selectors) {
    try {
      const handle = await page.$(sel);
      if (!handle) continue;
      const visible = await handle.isVisible().catch(() => false);
      await handle.dispose().catch(() => undefined);
      if (visible) return true;
    } catch {
      continue;
    }
  }
  return false;
}
