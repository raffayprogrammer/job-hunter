---
name: job-hunt
description: Collect today's matching jobs into a dated Excel file in daily/, from ~20 public job boards, Workable, Ashby and (optionally) the user's own LinkedIn. On first use, or when the user wants to change what jobs they look for, interview them first and write profile.json. Use when the user says /job-hunt, asks for today's jobs, or asks to set up or change their job search.
---

# /job-hunt

Everything runs from the project root (the folder holding `jobhunt.py`). Hours: 24 by default; on Mondays 72 to
cover the weekend; a number after the command (`/job-hunt 48`) overrides it.

## 0. First: what jobs does this person want?

If `profile.json` does not exist, or the user asks to change their search ("different jobs", "change my profile",
"set up"), interview them **before running anything**. Ask with the AskUserQuestion tool where the answer is a
choice, and in plain chat where it is free text. Keep it to these questions:

1. **What jobs?** The roles they want, in their own words (e.g. "AI automation engineer, n8n developer, CRM
   specialist" or "junior data analyst, Power BI developer"). Ask for the tools or skills they work with too.
2. **Seniority:** skip senior roles (Head, Director, Lead, Manager, Principal, Staff, Architect), or include them?
3. **Where they live:** country, the cities they could work on-site in, and their time zone.
4. **Work mode:** remote, on-site, or both.
5. **Remote reach:** only remote jobs that say they are open to their country/region, or also remote jobs tied to one
   other country (marked 🌍 so they can check whether that company hires from abroad)?
6. **Countries to exclude:** jobs based in countries they cannot take (optional).
7. **LinkedIn:** use their own LinkedIn account too (read-only: it searches and reads, never applies, messages,
   likes or follows)? If yes: skip jobs with 100+ applicants? Only small companies (e.g. up to 50 employees), or any
   size?

Then build `profile.json` from `profile.example.json` (same fields) and fill in what they did not say yourself:

- `search_phrases`: 4-8 **short** phrases (2-3 words). LinkedIn's search returns nothing for long phrases or lists.
- `title_keywords`: words a matching job **title** contains. Include common variants and plurals, and use `*` for
  "up to 3 words" (`"AI * engineer"` matches "AI Systems Engineer"). These decide what is kept, so be generous with
  real synonyms and strict about unrelated roles.
- `related_keywords`: looser words that are worth a look from LinkedIn/Workable searches (used only with `--loose`).
- `tools`: tools/skills that count when the description mentions them.
- `exclude_title_words`: titles that share a keyword but are a different job (for "automation": test automation,
  PLC, HVAC...). Think about what their keywords would wrongly catch.
- `open_regions` / `check_regions`: region words that open a remote job to them (their continent, time zone like
  "GMT+5") and places worth a manual check.
- `timezone`: an IANA name such as `Asia/Karachi`, `Europe/London`, `America/New_York`.
- `linkedin.remote_search_countries`: up to 5 countries that hire remotely in their field. Every extra country
  multiplies LinkedIn page views, so keep it short.
- `linkedin.post_queries`: 3-6 searches like `hiring <role>`; `onsite_post_queries`: `hiring <city> <role>`.
- `linkedin.max_job_pages_per_run`: leave at 30 or lower (more risks a LinkedIn rate-limit).
- `linkedin.max_applicants` / `max_company_size`: from their answers, 0 = no limit.

Show them a short summary (roles, keywords, where, filters), apply their corrections, then write `profile.json`.
Never commit it: it is personal and git-ignored.

## 1. One-time install (only if not done yet)

- `pip install -r requirements.txt`
- If LinkedIn is enabled: `cd linkedin-runner && npm install`, then `npm run login`. A Chrome window opens on
  LinkedIn's sign-in page; **the user signs in themselves** (you never ask for or handle their password). The
  sign-in is kept in `linkedin-runner/browser-profile/`, so this is needed once.
- Needs Python 3.10+, Node.js 22+ and Google Chrome. If one is missing, say which and how to install it.

## 2. LinkedIn (skip if disabled in the profile, or the user says "quick" / "no linkedin")

Run in the background from `linkedin-runner/`, one after the other (they share one Chrome profile), and only start the
on-site run if `work_modes` includes `onsite`:

    npm run jobs -- --hours N
    npm run jobs -- --onsite --hours N

Each takes 20-60 minutes because it waits like a person between pages.
- **Exit code 2 = LinkedIn showed a security check or rate-limit notice. Stop. Never retry.** Tell the user to open
  the runner's Chrome window, deal with it by hand, and give LinkedIn a day.
- "not signed in" = ask the user to run `npm run login` in `linkedin-runner`.
- Run it at most about once a day.

## 3. Build the Excel file(s)

From the project root, in the background:

    python -u jobhunt.py --hours N               # all public sources + the LinkedIn data
    python -u jobhunt.py --onsite --hours N      # if on-site is wanted: office/hybrid jobs in their cities

Optional extras when the user asks: `--boards` (Workable + Ashby, ~20 min), `--linkedin-only`, `--loose` (also
description and related-title matches), `--fresh` (show jobs again that earlier files already had).

## 4. Report

A short list: how many jobs, the file path(s), then ✅ jobs (open to them) first with title, company and source, then
the best ⚠️ (check) and 🌍 (one-country remote) ones. Call out rows that have an email. Mention any source that
FAILED. Do not edit the Excel files by hand; the script owns them.
