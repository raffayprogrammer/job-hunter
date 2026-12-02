# job-hunter

Every day, collect the fresh job posts that fit **you** into one Excel file. You choose the roles, the country you
live in, remote or on-site, seniority and so on, and job-hunter does the searching.

It reads about 20 public job sources plus Workable and Ashby. Optionally it also searches **your own LinkedIn**:
jobs and "we're hiring" posts, which often include a recruiter's email. It keeps only jobs posted in the last 24
hours that match your profile and that you can actually apply to from where you live. The result is
`daily/<date> - <label> Jobs.xlsx`.

You set it up with [Claude Code](https://www.anthropic.com/claude-code). On first run it asks what jobs you want,
then runs everything for you. You can also use it without Claude (see the end of this page).

## What you need

- **Claude Code** with your own Claude account: `npm install -g @anthropic-ai/claude-code`
- **Python 3.10+**
- **Node.js 22+** and **Google Chrome** (only for the LinkedIn part)
- **A LinkedIn account** (optional): you sign in to your own account, in a Chrome window the tool opens

## Setup

```bash
git clone https://github.com/raffayprogrammer/job-hunter.git
cd job-hunter
pip install -r requirements.txt
cd linkedin-runner && npm install && cd ..     # only if you want LinkedIn
claude
```

In Claude Code, type:

```
/job-hunt
```

The first time, Claude asks you:

1. What jobs you want (roles, tools and skills)
2. Whether to skip senior roles
3. Where you live (country, cities, time zone)
4. Remote, on-site or both
5. Whether to keep remote jobs that are limited to one other country
6. Countries to exclude
7. Whether to use LinkedIn: and if so, whether to skip jobs with 100+ applicants or companies above a certain size

It turns your answers into `profile.json` (search phrases, title keywords, words to exclude and so on) and shows you
a summary before saving it. If LinkedIn is on, it then runs `npm run login`: a Chrome window opens, and **you** sign
in. Your password never goes through Claude or this code.

After that, `/job-hunt` each day does the whole run. Say "change what jobs I want" to redo the questions.

## What you get

One row per job, best first:

| Mark | Meaning |
|---|---|
| ✅ | Open to you: no country limit, your country/region, or an office in your city |
| ⚠️ | Worth a check: e.g. remote within Europe, or a LinkedIn post with no location |
| 🌍 | Remote, but tied to one country: check that they hire from abroad |

Each row also has the posted time, the source, a link, and when known: the company's LinkedIn page, the hiring
contact, an email from the post, the company size and the applicant count. A **Status** dropdown (New, Applied,
Emailed, Interview...) lets you track applications.

## Sources

Himalayas, Remotive, RemoteOK, Jobicy, We Work Remotely, Working Nomads, Arbeitnow, Jobspresso, NoDesk, Wellfound,
DailyRemote, Hacker News "Who is hiring", Freelancer.com, the n8n and Make community job boards, a few tech
companies' careers pages, **Workable** (all companies), **Ashby** (about 3,000 company boards, `--boards`), and
**LinkedIn** jobs and hiring posts.

## About the LinkedIn part

- **Read-only.** It runs searches and opens job pages. It never applies, messages, likes, follows or connects.
- It uses its own Chrome profile in `linkedin-runner/browser-profile/`, separate from your normal browser.
- It waits like a person between pages, so one run takes 20-60 minutes.
- **LinkedIn limits automated browsing.** If it shows a security check or a "too many requests" notice, the runner
  stops at once (exit code 2). Open that Chrome window, deal with it by hand, and wait a day. Keep runs to about one a
  day, a few countries, and `max_job_pages_per_run` around 30. Use it at your own risk and within LinkedIn's terms.
- Reading the **company size** from job pages is still unreliable. If you set `max_company_size`, jobs whose size
  could not be read are kept and marked "size not checked".

## Without Claude Code

```bash
python jobhunt.py --setup                        # the same questions, in the terminal
cd linkedin-runner && npm run login && cd ..     # once, if you want LinkedIn
cd linkedin-runner && npm run jobs && cd ..      # LinkedIn search (add -- --onsite for office jobs)
python jobhunt.py                                # build today's Excel file
```

Useful flags: `--hours 72`, `--onsite`, `--boards`, `--linkedin-only`, `--loose`, `--fresh`, `--max-applicants 100`,
`--max-company-size 50`. Run `python jobhunt.py -h` for all of them.

## Privacy

Everything stays on your computer. `profile.json`, `daily/`, `data/` and the LinkedIn browser profile are in
`.gitignore`, so they are never committed.
