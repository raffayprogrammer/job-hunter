/**
 *   npm run jobs                       remote jobs from the last 24h
 *   npm run jobs -- --hours 72         e.g. on Monday, to cover the weekend
 *   npm run jobs -- --onsite           office / hybrid jobs in your home cities
 *
 * Read-only: searches LinkedIn jobs and "hiring" posts and opens some job pages
 * for the company, its size, the applicant count and the hiring team. Never
 * follows, likes, messages or applies. Writes ../data/linkedin[-onsite]/<date>.json,
 * which jobhunt.py turns into the day's Excel file.
 *
 * What to search comes from ../profile.json. Env vars (JOB_QUERIES etc., see
 * .env.example) override it for a one-off run.
 */
import * as fs from 'fs';
import * as path from 'path';
import { config } from './config';
import { loadProfile } from './profile';
import { getBrowser, closeBrowser } from './linkedin/chrome';
import { checkSession } from './linkedin/session';
import {
  searchJobs, readJobDetail, jobSearchUrl, searchHiringPosts, hiringPostsUrl, type JobCard, type JobDetail, type HiringPost,
} from './linkedin/jobs';
import { LinkedInBlockedError, describeSession } from './linkedin/types';
import { jitteredDelayMs, sleep } from './pacing';
import { log } from './logger';

const profile = loadProfile();
const ONSITE = process.argv.includes('--onsite');
const env = (k: string, fallback: string) => (process.env[k]?.trim() ? process.env[k]!.trim() : fallback);
const split = (s: string, sep: string) => s.split(sep).map((x) => x.trim()).filter((x) => x && x.toLowerCase() !== 'none');

// LinkedIn's AI search wants short phrases; each is searched in each location,
// so phrases x locations search pages per run. Keep both lists short.
const QUERIES = split(env('JOB_QUERIES', profile.search_phrases.join('|')), '|');
const LOCATIONS = split(env('JOB_LOCATIONS', (ONSITE
  ? profile.home_cities
  : [profile.home_country, ...profile.linkedin.remote_search_countries].filter(Boolean)).join(',')), ',');
// "Hiring" post searches: not tied to a country; the post often names a person or an email.
const POST_QUERIES = split(env('JOB_POST_QUERIES', (ONSITE
  ? profile.linkedin.onsite_post_queries
  : profile.linkedin.post_queries).join('|')), '|');
// Job pages opened per run. LinkedIn showed a rate-limit wall after ~40 job
// pages on top of ~80 search pages in one run, so keep this modest.
const MAX_DETAILS = Number(env('MAX_JOB_DETAILS_PER_RUN', String(profile.linkedin.max_job_pages_per_run)));
const OUT_DIR = env('JOBS_OUTPUT_DIR', path.join(config.projectRoot, 'data', ONSITE ? 'linkedin-onsite' : 'linkedin'));
// Page views are saved by not opening jobs jobhunt.py would drop anyway (0 = off).
const MAX_APPLICANTS = Number(env('JOB_MAX_APPLICANTS', String(profile.linkedin.max_applicants)));
const MAX_COMPANY_SIZE = Number(env('JOB_MAX_COMPANY_SIZE', String(profile.linkedin.max_company_size)));
// Titles not worth a page view ("none" = open everything).
const SKIP_TITLES = env('JOB_DETAIL_SKIP', '\\b(head|director|vp|vice president|chief|principal|staff|lead|manager|architect)\\b');
const SKIP_TITLE_RE = SKIP_TITLES.toLowerCase() === 'none' ? null : new RegExp(SKIP_TITLES, 'i');

interface SavedJob extends JobCard {
  searchedLocation: string;
  foundAt: string;
  detail: JobDetail | null;
}

/** "Over 100 applicants" -> 100, "23 applicants" -> 23. */
const applicantCount = (s: string | null | undefined): number | null => {
  const m = s?.replace(/,/g, '').match(/(\d+)/);
  return m ? Number(m[1]) : null;
};
/** "11-50 employees" -> 50, "10,001+ employees" -> 10001. */
const sizeTop = (s: string | null | undefined): number | null => {
  const n = s?.replace(/,/g, '').match(/\d+/g);
  return n ? Number(n[n.length - 1]) : null;
};

/** "3 hours ago" -> an ISO time, relative to when the page was read. */
function postedAt(text: string | null | undefined, readAt: Date): string | null {
  const m = text?.match(/(\d+)\s+(second|minute|hour|day|week|month)s?/i);
  if (!m) return null;
  const unitMs: Record<string, number> = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5, month: 2592e6 };
  return new Date(readAt.getTime() - Number(m[1]) * unitMs[m[2].toLowerCase()]).toISOString();
}

function localDate(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: profile.timezone }).format(d); // YYYY-MM-DD
}

function loadKnownIds(): Set<string> {
  const ids = new Set<string>();
  if (!fs.existsSync(OUT_DIR)) return ids;
  for (const f of fs.readdirSync(OUT_DIR).filter((n) => n.endsWith('.json')).sort().slice(-7)) {
    const data = JSON.parse(fs.readFileSync(path.join(OUT_DIR, f), 'utf8'));
    for (const j of data.jobs ?? []) if (j.detail && 'companySize' in j.detail) ids.add(j.id);
  }
  return ids;
}

type SavedPost = HiringPost & { query: string; foundAt: string; postedAt: string | null };

function save(file: string, jobs: Map<string, SavedJob>, searches: object[], posts: SavedPost[] = []): void {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { jobs: [], searches: [] };
  const merged = new Map<string, SavedJob>((previous.jobs ?? []).map((j: SavedJob) => [j.id, j]));
  for (const [id, j] of jobs) merged.set(id, { ...merged.get(id), ...j, detail: j.detail ?? merged.get(id)?.detail ?? null });
  const allPosts = new Map<string, SavedPost>((previous.posts ?? []).map((p: SavedPost) => [p.key, p]));
  for (const p of posts) if (!allPosts.has(p.key)) allPosts.set(p.key, p);
  fs.writeFileSync(file, JSON.stringify({
    updatedAt: new Date().toISOString(),
    searches: [...(previous.searches ?? []), ...searches],
    jobs: [...merged.values()],
    posts: [...allPosts.values()],
  }, null, 2));
}

/** Post ages are short: "now", "12m", "3h", "2d", "1w", "1mo". */
function postAgeToIso(age: string, readAt: Date): string | null {
  if (/^now/i.test(age)) return readAt.toISOString();
  const m = age.match(/^(\d+)\s*(mo|[smhdw])/i);
  if (!m) return null;
  const unit: Record<string, number> = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5, mo: 2592e6 };
  return new Date(readAt.getTime() - Number(m[1]) * unit[m[2].toLowerCase()]).toISOString();
}

async function main(): Promise<void> {
  const hoursArg = process.argv.indexOf('--hours');
  const hours = hoursArg > -1 ? Number(process.argv[hoursArg + 1]) : 24;
  const file = path.join(OUT_DIR, `${localDate(new Date())}.json`);
  const jobs = new Map<string, SavedJob>();
  if (!QUERIES.length) throw new Error('profile.json has no search_phrases. Run /job-hunt in Claude Code to set it up.');
  if (!LOCATIONS.length) throw new Error(ONSITE ? 'profile.json has no home_cities for --onsite.' : 'profile.json has no home_country or remote_search_countries.');
  log.step(`${ONSITE ? 'On-site' : 'Remote'} search: ${QUERIES.length} phrases x ${LOCATIONS.length} locations, ${POST_QUERIES.length} post searches, up to ${MAX_DETAILS} job pages.`);

  // A tab of our own, closed again at the end.
  const browser = await getBrowser();
  const page = await browser.newPage();
  await page.bringToFront().catch(() => undefined);
  page.setDefaultTimeout(20_000);
  page.setDefaultNavigationTimeout(45_000);

  try {
    const s = await checkSession(page);
    if (s.state !== 'ok') {
      log.error(`LinkedIn: ${describeSession(s)} Run "npm run login" in linkedin-runner, then try again.`);
      process.exitCode = 1;
      return;
    }

    for (const location of LOCATIONS) {
      for (const query of QUERIES) {
        await sleep(jitteredDelayMs(15, 50));
        const url = jobSearchUrl({ query, location, hours });
        try {
          const { cards, appliedLocation } = await searchJobs(page, url);
          const readAt = new Date();
          // Filtered here: LinkedIn no longer honours the remote filter in the URL.
          const kept = cards.filter((c) => (ONSITE ? !c.remote : c.remote));
          for (const c of kept) {
            if (!jobs.has(c.id)) jobs.set(c.id, { ...c, searchedLocation: location, foundAt: readAt.toISOString(), detail: null });
          }
          // Saved after every search, so a run stopped part way keeps what it found.
          save(file, jobs, [{ location, query, appliedLocation, url, found: cards.length, kept: kept.length, at: readAt.toISOString() }]);
          log.ok(`${location} / "${query}": ${kept.length} ${ONSITE ? 'on-site/hybrid' : 'remote'} of ${cards.length} (LinkedIn searched: ${appliedLocation || '?'})`);
        } catch (e: any) {
          if (e instanceof LinkedInBlockedError) throw e;
          log.warn(`${location} / "${query}": ${e.message}`);
          save(file, jobs, [{ location, query, url, error: e.message }]);
        }
      }
    }

    for (const query of POST_QUERIES) {
      await sleep(jitteredDelayMs(15, 50));
      const url = hiringPostsUrl(query, hours);
      try {
        const readAt = new Date();
        const posts = (await searchHiringPosts(page, url)).map((p) => ({ ...p, query, foundAt: readAt.toISOString(), postedAt: postAgeToIso(p.age, readAt) }));
        const withEmail = posts.filter((p) => p.emails.length).length;
        save(file, new Map(), [{ kind: 'posts', query, url, found: posts.length, at: readAt.toISOString() }], posts);
        log.ok(`Posts "${query}": ${posts.length} found, ${withEmail} with an email`);
      } catch (e: any) {
        if (e instanceof LinkedInBlockedError) throw e;
        log.warn(`Posts "${query}": ${e.message}`);
      }
    }

    // Newest first; a job already read on an earlier day is not opened again.
    // Some companies post one job many times under different ids, so a
    // company + title pair is read once.
    const known = loadKnownIds();
    const sameJob = new Set<string>();
    let skipped = 0;
    const toRead = [...jobs.values()]
      .filter((j) => !known.has(j.id))
      .filter((j) => {
        const many = MAX_APPLICANTS && (applicantCount(j.applicants) ?? 0) >= MAX_APPLICANTS;
        const senior = SKIP_TITLE_RE?.test(j.title);
        if (many || senior) skipped++;
        return !many && !senior;
      })
      .filter((j) => {
        const key = `${j.company}|${j.title}`.toLowerCase();
        return !sameJob.has(key) && !!sameJob.add(key);
      })
      .sort((a, b) => (postedAt(b.posted, new Date(b.foundAt)) ?? '').localeCompare(postedAt(a.posted, new Date(a.foundAt)) ?? ''))
      .slice(0, MAX_DETAILS);
    log.step(`Reading ${toRead.length} job pages for company size, applicants and hiring team (${skipped} skipped by title or applicants)…`);
    const bigCompanies = new Set<string>();
    for (const j of toRead) {
      if (MAX_COMPANY_SIZE && bigCompanies.has(j.company.toLowerCase())) {
        log.info(`  ${j.title} — ${j.company} — skipped, company too big`);
        continue;
      }
      await sleep(jitteredDelayMs(10, 35));
      try {
        const readAt = new Date();
        const detail = await readJobDetail(page, j.id);
        j.detail = detail;
        j.posted = j.posted || detail.posted || '';
        (j as any).postedAt = postedAt(j.posted, readAt);
        const who = detail.hiring.map((h) => h.name).join(', ') || 'no hiring team shown';
        if (MAX_COMPANY_SIZE && (sizeTop(detail.companySize) ?? 0) > MAX_COMPANY_SIZE) bigCompanies.add(j.company.toLowerCase());
        log.info(`  ${j.title} — ${detail.companyName ?? j.company} — ${detail.companySize ?? 'size ?'} — ${detail.applicants ?? (j.applicants || 'applicants ?')} — ${who}`);
      } catch (e: any) {
        if (e instanceof LinkedInBlockedError) throw e;
        log.warn(`  ${j.title}: ${e.message}`);
      }
      save(file, new Map([[j.id, j]]), []);
    }
    for (const j of jobs.values()) (j as any).postedAt ??= postedAt(j.posted, new Date(j.foundAt));
    save(file, jobs, []);
    log.ok(`${jobs.size} LinkedIn jobs saved to ${file}`);
  } catch (e: any) {
    save(file, jobs, []);
    if (e instanceof LinkedInBlockedError) {
      log.error(`LinkedIn put up a wall: ${e.message} Stopped. Open the runner's Chrome window and deal with it by hand, and give LinkedIn a day before running again.`);
      process.exitCode = 2;
      return;
    }
    throw e;
  } finally {
    await page.close().catch(() => undefined);
    await closeBrowser();
  }
}

main().catch((e) => {
  log.error(e.stack ?? e.message);
  process.exit(1);
});
