/**
 * LinkedIn job search — read only. Lists jobs posted in the last N hours and
 * reads a job's own page for its company page and hiring team. Nothing here
 * clicks Apply, Save, Follow or Message.
 *
 * Result cards carry componentkey="job-card-component-ref-<jobId>" (class
 * names are hashed and rotate), and are read as plain text by shape.
 */
import type { Page } from 'puppeteer-core';
import { assertNoBarrier } from './session';
import { normaliseCompanyUrl } from './parse';
import { sleep, jitteredDelayMs, randInt } from '../pacing';

export interface JobCard {
  id: string;
  url: string;
  title: string;
  company: string;
  location: string;
  posted: string;
  remote: boolean;
  /** A card badge like "23 applicants", when the card shows one. */
  applicants: string;
  lines: string[];
}

export interface HiringPerson {
  name: string;
  title: string;
  url: string;
}

export interface JobDetail {
  companyName: string | null;
  companyLinkedIn: string | null;
  posted: string | null;
  workplace: string | null;
  applicants: string | null;
  /** From the "About the company" box, e.g. "11-50 employees". */
  companySize: string | null;
  hiring: HiringPerson[];
}

export interface JobSearchPage {
  cards: JobCard[];
  noResults: boolean;
  /** The location LinkedIn says it searched, e.g. "Pakistan" — logged to catch misreads. */
  appliedLocation: string;
}

/** LinkedIn geoIds. All of these were seen honoured on 2026-11-09 (the log shows "LinkedIn searched: <country>"); Worldwide is not. */
export const GEO_IDS: Record<string, string> = {
  pakistan: '101022442',
  'united arab emirates': '104305776',
  'saudi arabia': '100459316',
  'united kingdom': '101165590',
  'united states': '103644278',
  germany: '101282230',
  netherlands: '102890719',
  canada: '101174742',
  australia: '101452733',
};

/**
 * LinkedIn's AI job search (since 2026). Checked 2026-11-08: it ignores
 * location= and f_WT (remote), honours geoId for Pakistan but not Worldwide
 * (92000000 still searched Pakistan), and the old /jobs/search/ URL
 * redirects here adding a saved salary filter that hid most results.
 * f_TPR=rN is "posted in the last N seconds". Long keyword lists return
 * nothing; short phrases work. Remote is filtered from the cards instead.
 * A location without a known geoId goes into the words ("… in Dubai").
 */
export function jobSearchUrl(o: { query: string; location: string; hours: number }): string {
  const geoId = GEO_IDS[o.location.toLowerCase()];
  const p = new URLSearchParams({
    keywords: geoId ? o.query : `${o.query} in ${o.location}`,
    ...(geoId ? { geoId } : {}),
    f_TPR: `r${Math.round(o.hours * 3600)}`,
  });
  return `https://www.linkedin.com/jobs/search-results/?${p}`;
}

export const jobViewUrl = (id: string): string => `https://www.linkedin.com/jobs/view/${id}/`;

const CARD = '[componentkey^="job-card-component-ref-"]';
const NO_RESULTS = /no matching jobs found|^0 results|we couldn.t find/im;
const POSTED = /\b(?:reposted\s+)?\d+\s+(?:second|minute|hour|day|week|month)s?\s+ago\b/i;
const APPLICANTS = /\b(?:over\s+)?\d[\d,]*\+?\s+(?:applicants?|people clicked apply)\b/i;

export async function searchJobs(page: Page, url: string): Promise<JobSearchPage> {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page
    .waitForFunction(
      (sel, re) => !!document.querySelector(sel) || new RegExp(re, 'im').test(document.querySelector('main')?.textContent ?? ''),
      { timeout: 25_000 }, CARD, NO_RESULTS.source
    )
    .catch(() => undefined);
  await sleep(jitteredDelayMs(2, 4));
  await assertNoBarrier(page, 'job search');

  // The result list is its own scroll pane and renders cards as they come
  // into view, so scroll that pane, not the window.
  for (let i = 0; i < randInt(5, 8); i++) {
    const moved = await page.evaluate((sel, dy) => {
      for (let n = document.querySelector(sel)?.parentElement; n; n = n.parentElement) {
        const style = getComputedStyle(n);
        if (/(auto|scroll)/.test(style.overflowY) && n.scrollHeight > n.clientHeight + 50) {
          const before = n.scrollTop;
          n.scrollTop += dy;
          return n.scrollTop !== before;
        }
      }
      window.scrollBy(0, dy);
      return false;
    }, CARD, randInt(400, 800));
    await sleep(jitteredDelayMs(0.7, 1.8));
    if (!moved && i > 2) break;
  }

  const { raw, noResults, head } = (await page.evaluate((sel, re) => {
    const byId = new Map<string, string[]>();
    for (const el of document.querySelectorAll(sel)) {
      const id = (el.getAttribute('componentkey') ?? '').match(/(\d+)$/)?.[1];
      if (!id || byId.has(id)) continue; // the card and its inner block share the key
      byId.set(id, ((el as HTMLElement).innerText ?? '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 14));
    }
    const main = (document.querySelector('main') as HTMLElement | null)?.innerText ?? '';
    return {
      raw: [...byId.entries()].map(([id, lines]) => ({ id, lines })),
      noResults: new RegExp(re, 'im').test(main),
      head: main.split(/how promoted jobs/i)[0].split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3),
    };
  }, CARD, NO_RESULTS.source)) as { raw: { id: string; lines: string[] }[]; noResults: boolean; head: string[] };

  const cards = raw.map((r) => parseJobCard(r.id, r.lines)).filter((c): c is JobCard => !!c);
  if (!cards.length && !noResults) {
    throw new Error('The job search page came back empty without saying there are no results — treating it as a failed load.');
  }
  // Header reads "18 results | Pakistan | …"; the location is the line after the count.
  const appliedLocation = head.find((l) => !/^\d[\d,]*\+? results?$/i.test(l)) ?? '';
  return { cards, noResults, appliedLocation };
}

/** Card lines by shape: title (twice; "Selected, " / "(Verified job)" decorations), company, location, then badges. */
export function parseJobCard(id: string, lines: string[]): JobCard | null {
  const clean = (s: string) => s.replace(/^selected,\s*/i, '').replace(/\s*\(verified job\)$/i, '').trim();
  const title = clean(lines[0] ?? '');
  if (!title) return null;
  const rest = lines.map(clean).filter((l) => l && l !== title && l !== '·');
  const badge = /^(promoted|viewed|easy apply|applied|saved|actively (reviewing applicants|recruiting)|be an early applicant|.*\d+ (applicants?|benefits?|connections?|school alumni?)|.*alumni work here|.*connection works? here|.*verified job)$/i;
  const company = rest.find((l) => !badge.test(l) && !POSTED.test(l)) ?? '';
  const location = rest[rest.indexOf(company) + 1] ?? '';
  const posted = rest.find((l) => POSTED.test(l))?.match(POSTED)?.[0] ?? '';
  return {
    id, url: jobViewUrl(id), title, company,
    location: POSTED.test(location) || badge.test(location) ? '' : location,
    posted,
    remote: /\bremote\b/i.test(location) || /\bremote\b/i.test(title),
    applicants: rest.find((l) => APPLICANTS.test(l))?.match(APPLICANTS)?.[0] ?? '',
    lines,
  };
}

export interface HiringPost {
  /** The post's own key from the page; posts carry no permalink in search results. */
  key: string;
  author: string;
  authorUrl: string | null;
  authorIsCompany: boolean;
  age: string;
  text: string;
  jobUrl: string | null;
  jobTitle: string;
  jobLocation: string;
  emails: string[];
}

/**
 * Post search with datePosted is not tied to the account's country, unlike
 * job search. Each result is [componentkey^="expanded"…"FeedType_FLAGSHIP_SEARCH"]
 * (checked 2026-11-08); a post that shares a job also links /jobs/view/<id>.
 */
export function hiringPostsUrl(query: string, hours: number): string {
  const p = new URLSearchParams({
    keywords: query,
    datePosted: hours <= 24 ? '"past-24h"' : '"past-week"',
    sortBy: '"date_posted"',
  });
  return `https://www.linkedin.com/search/results/content/?${p}`;
}

const POST_CARD = '[componentkey^="expanded"][componentkey$="FeedType_FLAGSHIP_SEARCH"]';
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export async function searchHiringPosts(page: Page, url: string): Promise<HiringPost[]> {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page
    .waitForFunction((sel) => !!document.querySelector(sel) || /no results found/i.test(document.querySelector('main')?.textContent ?? ''),
      { timeout: 25_000 }, POST_CARD)
    .catch(() => undefined);
  await sleep(jitteredDelayMs(2, 4));
  await assertNoBarrier(page, 'post search');
  for (let i = 0; i < randInt(3, 5); i++) {
    await page.evaluate((dy) => window.scrollBy(0, dy), randInt(500, 900));
    await sleep(jitteredDelayMs(0.8, 2));
  }

  const raw = (await page.evaluate((sel) => [...document.querySelectorAll(sel)].map((c) => {
    const links = [...c.querySelectorAll('a')].map((a) => ({ href: (a as HTMLAnchorElement).href.split('?')[0], text: ((a as HTMLElement).innerText ?? '').trim() }));
    return { key: c.getAttribute('componentkey') ?? '', links, text: (c as HTMLElement).innerText ?? '' };
  }), POST_CARD)) as { key: string; links: { href: string; text: string }[]; text: string }[];

  return raw.map((r) => {
    const lines = r.text.split('\n').map((l) => l.trim()).filter((l) => l && l !== 'Feed post' && l !== '​');
    const authorLink = r.links.find((l) => /linkedin\.com\/(in|company)\//.test(l.href) && l.text);
    const job = r.links.find((l) => /\/jobs\/view\/\d+/.test(l.href) && l.text && !/^view job$/i.test(l.text));
    // The job preview repeats title, company, then a location line ending "(Remote)" etc.
    const jobTitle = job ? job.text.split('\n')[0].replace(/\s*\(verified job\)$/i, '').trim() : '';
    const jobLocation = lines.find((l) => /\((remote|hybrid|on-site)\)$/i.test(l)) ?? '';
    return {
      key: r.key.replace(/^expanded|FeedType_FLAGSHIP_SEARCH$/g, ''),
      author: (authorLink?.text ?? lines[0] ?? '').split('\n')[0].trim(),
      authorUrl: authorLink?.href ?? null,
      authorIsCompany: !!authorLink && /\/company\//.test(authorLink.href),
      age: lines.find((l) => /^(now|\d+\s*[smhdw]o?)\b/i.test(l) && l.length < 12) ?? '',
      text: lines.slice(1).join('\n').slice(0, 3000),
      jobUrl: job ? job.href.replace(/\/$/, '/') : null,
      jobTitle,
      jobLocation,
      emails: [...new Set((r.text.match(EMAIL) ?? []).map((e) => e.toLowerCase()))],
    };
  }).filter((p) => p.text);
}

export async function readJobDetail(page: Page, id: string): Promise<JobDetail> {
  await page.goto(jobViewUrl(id), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('main h1, h1', { timeout: 20_000 }).catch(() => undefined);
  await sleep(jitteredDelayMs(4, 12)); // reading the job before anything else
  await assertNoBarrier(page, 'job page');
  // "About the company" (with its size) sits near the bottom and loads as it scrolls into view.
  for (let i = 0; i < randInt(4, 6); i++) {
    await page.evaluate((dy) => {
      window.scrollBy(0, dy);
      for (let n = document.querySelector('main h1')?.parentElement; n; n = n.parentElement) {
        if (/(auto|scroll)/.test(getComputedStyle(n).overflowY) && n.scrollHeight > n.clientHeight + 50) { n.scrollTop += dy; break; }
      }
    }, randInt(500, 900));
    await sleep(jitteredDelayMs(0.8, 2.2));
  }

  const d = (await page.evaluate(() => {
    const main = document.querySelector('main') ?? document.body;
    const text = (main as HTMLElement).innerText ?? '';
    // Only inside "About the company": lower down, similar-company cards carry their own sizes.
    const about = text.search(/about the company/i);
    const size = about < 0 ? null
      : text.slice(about, about + 600).match(/\b\d[\d,]*\s*[-–]\s*\d[\d,]*\s+employees\b|\b\d[\d,]*\+\s+employees\b/i)?.[0] ?? null;
    const companyLink = [...main.querySelectorAll('a[href*="/company/"]')].find(
      (a) => ((a as HTMLElement).innerText ?? '').trim()
    ) as HTMLAnchorElement | undefined;

    // "Meet the hiring team": the smallest block holding that heading and at
    // least one profile link.
    const hiring: { name: string; title: string; url: string }[] = [];
    const heading = [...main.querySelectorAll('h2, h3, span, div')].find(
      (el) => /^meet the hiring team$/i.test(((el as HTMLElement).innerText ?? '').trim())
    );
    let section: Element | null = heading ?? null;
    while (section && section !== main && !section.querySelector('a[href*="/in/"]')) section = section.parentElement;
    if (heading && section && section !== main) {
      const seen = new Set<string>();
      for (const a of section.querySelectorAll('a[href*="/in/"]')) {
        const url = ((a as HTMLAnchorElement).href ?? '').split('?')[0];
        if (!url || seen.has(url)) continue;
        seen.add(url);
        let card: Element = a;
        for (let n = a.parentElement; n && n !== section; n = n.parentElement) {
          const others = [...n.querySelectorAll('a[href*="/in/"]')].some((x) => ((x as HTMLAnchorElement).href ?? '').split('?')[0] !== url);
          if (others) break;
          card = n;
        }
        const lines = ((card as HTMLElement).innerText ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
        const name = (lines[0] ?? '').replace(/\s*•.*$/, '').trim();
        const title = lines.find(
          (l) => l !== lines[0] && !l.startsWith('•') && !/^(job poster|message|follow|connect|\d+(st|nd|rd|th)\+?|.*degree connection)$/i.test(l) && l.length > 3 && !l.includes(name)
        ) ?? '';
        if (name) hiring.push({ name, title, url });
      }
    }
    return {
      companyName: companyLink ? ((companyLink.innerText ?? '').split('\n')[0].trim() || null) : null,
      companyHref: companyLink?.href ?? null,
      text: text.slice(0, 3000),
      size,
      hiring,
    };
  })) as { companyName: string | null; companyHref: string | null; text: string; size: string | null; hiring: HiringPerson[] };

  return {
    companyName: d.companyName,
    companyLinkedIn: d.companyHref ? normaliseCompanyUrl(d.companyHref) : null,
    posted: d.text.match(POSTED)?.[0] ?? null,
    workplace: d.text.match(/\b(Remote|Hybrid|On-site)\b/)?.[1] ?? null,
    applicants: d.text.match(APPLICANTS)?.[0] ?? null,
    companySize: d.size,
    hiring: d.hiring.slice(0, 3),
  };
}
