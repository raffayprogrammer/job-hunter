# job-hunter

Collects fresh job posts that match the user's `profile.json` into a dated Excel file in `daily/`.

- `jobhunt.py`: public job boards, Workable, Ashby, plus the LinkedIn data below → `daily/<date> - <label> Jobs.xlsx`.
- `linkedin-runner/`: read-only LinkedIn job and "hiring" post search with the user's own signed-in account
  (TypeScript + puppeteer-core, its own Chrome profile). Writes `data/linkedin*/<date>.json`.
- `.claude/skills/job-hunt/SKILL.md`: the `/job-hunt` workflow.

Rules:
- **No `profile.json` yet? Start with the interview in `/job-hunt` step 0: ask what jobs the user wants before running anything.**
- Never commit `profile.json`, `data/`, `daily/`, `linkedin-runner/browser-profile/` or `.env`: they are personal.
- The LinkedIn runner is read-only. Never add code that applies, messages, likes, follows or connects.
- LinkedIn exit code 2 means a security check or rate-limit wall: stop, tell the user, never retry automatically.
- Keep LinkedIn page views low: `max_job_pages_per_run` around 30, a few countries, once a day.
