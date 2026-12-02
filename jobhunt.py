"""Daily job collector.

Pulls fresh jobs from public job feeds (and, optionally, from your own LinkedIn
via linkedin-runner/), keeps the ones that match profile.json, were posted in
the last N hours and are open to someone in your country, and writes them to a
dated Excel file in daily/.

What to look for lives in profile.json. In Claude Code, /job-hunt asks you and
writes it; without Claude, run `python jobhunt.py --setup`.

Usage:
    python jobhunt.py                    # job boards + LinkedIn data, last 24 hours
    python jobhunt.py --hours 72         # e.g. on Monday, to cover the weekend
    python jobhunt.py --linkedin-only    # only what linkedin-runner collected
    python jobhunt.py --onsite           # LinkedIn office/hybrid jobs in your home cities
    python jobhunt.py --boards           # only Workable + Ashby
    python jobhunt.py --fresh            # ignore jobs already shown on earlier days
"""
import argparse
import html
import json
import re
import sys
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

try:
    from openpyxl import Workbook, load_workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.worksheet.datavalidation import DataValidation
except ImportError:
    sys.exit("openpyxl is missing: run  pip install -r requirements.txt")

ROOT = Path(__file__).resolve().parent
PROFILE_FILE = ROOT / "profile.json"
EXAMPLE_PROFILE = ROOT / "profile.example.json"
DAILY_DIR = ROOT / "daily"
DATA_DIR = ROOT / "data"
SEEN_FILE = DATA_DIR / "seen.json"
SEEN_LINKEDIN_FILE = DATA_DIR / "seen_linkedin.json"  # the LinkedIn-only file keeps its own memory
ONSITE_SEEN_FILE = DATA_DIR / "seen_onsite.json"
BOARDS_SEEN_FILE = DATA_DIR / "seen_boards.json"
LINKEDIN_DIR = DATA_DIR / "linkedin"            # written by `npm run jobs` in linkedin-runner/
ONSITE_DIR = DATA_DIR / "linkedin-onsite"       # written by `npm run jobs -- --onsite`
ASHBY_SLUGS_FILE = ROOT / "ashby_slugs.txt"
UA = {"User-Agent": "Mozilla/5.0 (job-hunter personal script)"}
STATUSES = ["New", "Applied", "Emailed", "Followed up", "Replied", "Interview", "Rejected", "Skip"]
NEVER = re.compile(r"(?!x)x")

# Set from profile.json by configure().
P = {}
HOME = ""
LOCAL_TZ = timezone.utc
HOME_RE = OPEN_LOC = CHECK_LOC = EXCLUDE_RE = NEVER
TOOLS = TITLE_HIT = TITLE_BLOCK = RELATED = NEVER
EXCLUDES_INDIA = False
SKIP_SENIOR = True
STRICT = True
KEEP_COUNTRY_JOBS = False  # keep remote jobs tied to one country (marked 🌍) instead of dropping them
ONSITE_CITY = ""            # --onsite: office/hybrid jobs in these cities only (comma-separated)
MAX_APPLICANTS = 0          # LinkedIn: drop jobs with this many applicants or more
MAX_COMPANY_SIZE = 0        # LinkedIn: drop companies above this many employees
LI_SIZE_DROPS = {"applicants": 0, "size": 0}


# --- profile -----------------------------------------------------------------

def phrase_pattern(phrase):
    """'AI * engineer' -> AI, up to 3 words, engineer. Spaces match any whitespace."""
    pat = "".join(r"(?:[\w/&+.-]+\s+){0,3}" if t == "*" else re.escape(t) + r"\s+" for t in phrase.split())
    if pat.endswith(r"\s+"):
        pat = pat[:-3]
    return pat + r"(?:s|es)?"


def words_re(words):
    words = [w.strip() for w in words or [] if w and w.strip()]
    if not words:
        return NEVER
    return re.compile(r"(?<![\w])(" + "|".join(phrase_pattern(w) for w in words) + r")(?![\w])", re.I)


# Extra giveaways for an excluded country: its cities and its currency words.
COUNTRY_EXTRAS = {
    "india": ["Bengaluru", "Bangalore", "Hyderabad", "Pune", "Mumbai", "Chennai", "Gurugram", "Gurgaon", "Noida",
              "New Delhi", "Delhi", "Kolkata", "Ahmedabad", "Kochi", "Jaipur", "Chandigarh", "Indore", "Coimbatore",
              "Karnataka", "Maharashtra", "Telangana", "Tamil Nadu", "Kerala", "Uttar Pradesh", "LPA", "CTC", "lakh",
              "lakhs", "crore", "crores", "INR"],
}


def load_profile():
    if not PROFILE_FILE.exists():
        sys.exit("No profile.json yet. In Claude Code run /job-hunt (it asks what jobs you want), "
                 "or run:  python jobhunt.py --setup")
    return json.loads(PROFILE_FILE.read_text(encoding="utf-8"))


def configure(p):
    global P, HOME, LOCAL_TZ, HOME_RE, OPEN_LOC, CHECK_LOC, EXCLUDE_RE, TOOLS, TITLE_HIT, TITLE_BLOCK, RELATED
    global EXCLUDES_INDIA, SKIP_SENIOR, STRICT, KEEP_COUNTRY_JOBS, MAX_APPLICANTS, MAX_COMPANY_SIZE
    P = p
    HOME = (p.get("home_country") or "").strip()
    try:
        from zoneinfo import ZoneInfo
        LOCAL_TZ = ZoneInfo(p.get("timezone") or "UTC")
    except Exception:
        print(f"  (timezone '{p.get('timezone')}' not found - using UTC; pip install tzdata on Windows)")
        LOCAL_TZ = timezone.utc
    home_words = [HOME] + (p.get("home_cities") or []) + (p.get("home_aliases") or [])
    HOME_RE = words_re(home_words)
    OPEN_LOC = words_re(["worldwide", "anywhere", "global", "globally", "international"] + [HOME] + (p.get("open_regions") or []))
    CHECK_LOC = words_re((p.get("check_regions") or []) + (p.get("home_cities") or []) + (p.get("home_aliases") or []))
    excluded = [c for c in p.get("exclude_countries") or [] if c.strip().lower() != HOME.lower()]
    EXCLUDES_INDIA = any(c.strip().lower() == "india" for c in excluded)
    EXCLUDE_RE = words_re(excluded + [w for c in excluded for w in COUNTRY_EXTRAS.get(c.strip().lower(), [])])
    TOOLS = words_re(p.get("tools"))
    TITLE_HIT = words_re((p.get("title_keywords") or []) + (p.get("tools") or []))
    TITLE_BLOCK = words_re(p.get("exclude_title_words"))
    RELATED = words_re(p.get("related_keywords"))
    SKIP_SENIOR = p.get("skip_senior", True)
    STRICT = p.get("strict_titles", True)
    KEEP_COUNTRY_JOBS = p.get("remote_scope", "worldwide") == "worldwide"
    li = p.get("linkedin") or {}
    MAX_APPLICANTS, MAX_COMPANY_SIZE = li.get("max_applicants") or 0, li.get("max_company_size") or 0


def ask(question, default=""):
    got = input(f"{question}" + (f" [{default}]" if default else "") + ": ").strip()
    return got or default


def ask_list(question, default):
    got = ask(question + " (comma-separated)", ", ".join(default))
    return [x.strip() for x in got.split(",") if x.strip()]


def setup():
    """Terminal version of the questions /job-hunt asks in Claude Code."""
    p = json.loads(EXAMPLE_PROFILE.read_text(encoding="utf-8"))
    if PROFILE_FILE.exists():
        p = json.loads(PROFILE_FILE.read_text(encoding="utf-8"))
    print("What jobs should job-hunter collect? Press Enter to keep the value in [brackets].\n")
    p["search_phrases"] = ask_list("Job searches to run, short phrases", p["search_phrases"])
    p["title_keywords"] = ask_list("Words a job TITLE must contain (* = up to 3 words)", p["title_keywords"])
    p["tools"] = ask_list("Tools/skills that also count when the description mentions them", p.get("tools") or [])
    p["exclude_title_words"] = ask_list("Title words that rule a job out", p["exclude_title_words"])
    p["skip_senior"] = ask("Skip senior roles (Head, Director, Lead, Manager, Principal...)? y/n",
                           "y" if p.get("skip_senior", True) else "n").lower().startswith("y")
    p["home_country"] = ask("Country you live in", p["home_country"])
    p["home_cities"] = ask_list("Cities you could work on-site in", p["home_cities"])
    p["timezone"] = ask("Your time zone (IANA name, e.g. Europe/London, America/New_York)", p["timezone"])
    modes = ask("Remote, on-site, or both? remote/onsite/both", "both" if len(p.get("work_modes", [])) > 1 else (p.get("work_modes") or ["remote"])[0])
    p["work_modes"] = ["remote", "onsite"] if modes == "both" else [modes]
    p["remote_scope"] = "worldwide" if ask(
        "Also keep remote jobs limited to one country (marked 🌍, check they hire abroad)? y/n",
        "y" if p.get("remote_scope") == "worldwide" else "n").lower().startswith("y") else "open_only"
    p["exclude_countries"] = ask_list("Countries whose jobs you can't take", p.get("exclude_countries") or [])
    li = p.setdefault("linkedin", {})
    li["enabled"] = ask("Use LinkedIn too (your own account, read-only)? y/n", "y" if li.get("enabled", True) else "n").lower().startswith("y")
    if li["enabled"]:
        li["remote_search_countries"] = ask_list("Countries to search LinkedIn for remote jobs", li.get("remote_search_countries") or [])
        li["post_queries"] = ask_list("LinkedIn 'hiring' post searches", li.get("post_queries") or [])
        li["max_applicants"] = int(ask("Skip LinkedIn jobs with this many applicants or more (0 = no limit)", str(li.get("max_applicants", 100))))
        li["max_company_size"] = int(ask("Skip companies bigger than N employees (0 = no limit, 50 = small companies only)", str(li.get("max_company_size", 0))))
    PROFILE_FILE.write_text(json.dumps(p, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nSaved {PROFILE_FILE}")


# --- relevance -------------------------------------------------------------

# "Engineer, Spain" / "Engineer (Full Remote - Poland)": the same job posted once per country.
COUNTRY_TAIL = re.compile(
    r"\s*[-–,(|]\s*(full remote\s*[-–]?\s*)?(remote\s*[-–]?\s*)?(spain|portugal|netherlands?|germany|france|"
    r"italy|poland|uk|united kingdom|ireland|emea|europe|latam|us|usa|canada|brazil|mexico|india|pakistan|"
    r"apac|romania|greece|austria|belgium|sweden|denmark|norway|finland|czech( republic)?|hungary)\b.*$", re.I)
# A generic title only counts via a tool mention if it is a working/technical role.
TECHY_TITLE = re.compile(
    r"\b(engineer|developer|specialist|architect|operations|ops|technical|systems|"
    r"crm|data|consultant|builder|analyst|automation|manager|coordinator)\b", re.I)
SENIOR_BLOCK = re.compile(
    r"\b(head|director|vp|vice president|chief|cto|ceo|coo|principal|staff|lead|manager|architect|founding|"
    r"president|partner|executive|distinguished|fellow)\b", re.I)


def job_key(j):
    title = re.sub(r"[^a-z0-9]+", " ", COUNTRY_TAIL.sub("", j["title"]).lower()).strip()
    return (j["company"] or "").lower().strip(), title


def match_reason(title, text):
    if TITLE_BLOCK.search(title):
        return None
    hit = TITLE_HIT.search(title)
    if hit:
        return f"Strong: '{hit.group(0)}' in title"
    tool = TOOLS.search(text or "")
    if tool and TECHY_TITLE.search(title):
        return f"Medium: mentions '{tool.group(0)}'"
    return None


def title_ok(title, head_only=False):
    """--strict: the title itself must match; senior roles out if the profile says so."""
    senior_text = title[:90] if head_only else title
    return (bool(TITLE_HIT.search(title)) and not TITLE_BLOCK.search(title)
            and not (SKIP_SENIOR and SENIOR_BLOCK.search(senior_text)))


# --- location --------------------------------------------------------------

# "Remote" on its own is unrestricted; "Remote - Texas" or "Remote New York" is not.
REMOTE_WORDS = re.compile(r"\b(remote|anywhere|fully remote|100% remote|work from home|wfh)\b", re.I)
# Country markers inside a job title, e.g. "Support Engineer, Canada" or "(U.S. Based)".
TITLE_COUNTRY = re.compile(
    r"(\bUSA?\b|\bU\.S\.|united states|canada|latam|latin america|brazil|mexico|india|"
    r"philippines|\bUK\b|united kingdom|australia|\bUS[- ]based)", re.I)


def excluded_place(text):
    """True for a location in an excluded country (or its currency), unless the same text names your country."""
    text = text or ""
    hit = EXCLUDE_RE.search(text) or (EXCLUDES_INDIA and "₹" in text)
    return bool(hit) and not HOME_RE.search(text)


def location_verdict(loc, title=""):
    """Returns (label, keep). '✅' open to you, '⚠️' worth checking, else dropped."""
    t = (loc or "").strip()
    if TITLE_COUNTRY.search(title) and not OPEN_LOC.search(t) and not HOME_RE.search(title):
        return f"❌ {t or 'title says region'}", False
    if not t:
        return "✅ Anywhere (not stated)", True
    if not REMOTE_WORDS.sub(" ", t).strip(" ,;-–()/|"):
        return f"✅ {t} (no country limit)", True
    if HOME_RE.search(t) or OPEN_LOC.search(t):
        return f"✅ {t[:80]}", True
    if CHECK_LOC.search(t):
        return f"⚠️ Check: {t[:70]}", True
    return f"❌ {t[:80]}", False


def one_country_label(where):
    return f"🌍 {where[:60]}: check they hire from {HOME or 'your country'}"


# --- helpers ---------------------------------------------------------------

def fetch(url, as_json=True, tries=4):
    req = urllib.request.Request(url, headers=UA)
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                body = r.read()
            return json.loads(body) if as_json else body.decode("utf-8", "replace")
        except OSError:  # flaky connection: DNS failures, resets, timeouts
            if attempt == tries - 1:
                raise
            time.sleep(2 * (attempt + 1))


def strip_html(s):
    return html.unescape(re.sub(r"<[^>]+>", " ", s or ""))


def slug(s):
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")


def parse_time(v):
    """Epoch seconds or ISO string -> aware UTC datetime."""
    if v is None or v == "":
        return None
    if isinstance(v, (int, float)):
        return datetime.fromtimestamp(v, timezone.utc)
    s = str(v).replace("Z", "+00:00")
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        try:
            dt = datetime.strptime(s, "%a, %d %b %Y %H:%M:%S %z")
        except ValueError:
            return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def job(source, title, company, url, posted, loc, text, remote="✅ Remote"):
    return dict(source=source, title=(title or "").strip(), company=(company or "").strip(),
                url=url, posted=parse_time(posted), loc=loc or "", text=text or "", remote=remote)


def phrases(limit=None):
    out = list(dict.fromkeys((P.get("search_phrases") or []) + (P.get("tools") or [])))
    return out[:limit] if limit else out


# --- sources ---------------------------------------------------------------
# Each source returns a list of job dicts; failures are reported, not fatal.

# Where the Himalayas feed was left off, so a wider window continues instead of restarting.
_himalayas = {"cursor": None, "oldest": None, "done": False}


def src_himalayas(cutoff):
    out, state = [], _himalayas
    for _ in range(600):  # feed is newest-first, 20 per page; ~3,500 jobs a day
        if state["done"] or (state["oldest"] and state["oldest"] < cutoff):
            break
        url = "https://himalayas.app/jobs/api?limit=20" + (f"&cursor={state['cursor']}" if state["cursor"] else "")
        try:
            d = fetch(url)
        except OSError:
            if not out:
                raise
            print(f"  himalayas: stopped early after {len(out)} jobs (network error)")
            break
        for j in d.get("jobs", []):
            out.append(job("Himalayas", j["title"], j.get("companyName"), j.get("applicationLink"),
                           j.get("pubDate"), ", ".join(j.get("locationRestrictions") or []),
                           strip_html(j.get("description") or j.get("excerpt"))))
        state["cursor"] = d.get("nextCursor")
        state["oldest"] = min((parse_time(j["pubDate"]) for j in d.get("jobs", [])), default=state["oldest"])
        state["done"] = not state["cursor"]
        time.sleep(0.3)
    return out


def src_remotive(cutoff):
    seen, out = set(), []
    for q in phrases(10):
        for j in fetch(f"https://remotive.com/api/remote-jobs?search={urllib.parse.quote(q)}")["jobs"]:
            if j["id"] in seen:
                continue
            seen.add(j["id"])
            out.append(job("Remotive", j["title"], j["company_name"], j["url"], j["publication_date"],
                           j.get("candidate_required_location"),
                           " ".join(j.get("tags") or []) + " " + strip_html(j.get("description"))))
    return out


def src_remoteok(cutoff):
    return [job("RemoteOK", j.get("position"), j.get("company"), j.get("url"), j.get("epoch"),
                j.get("location"), " ".join(j.get("tags") or []) + " " + strip_html(j.get("description")))
            for j in fetch("https://remoteok.com/api")[1:]]


def src_jobicy(cutoff):
    out = []
    # Jobicy rejects some tags outright (2-letter ones like "ai" give HTTP 400).
    for tag in [""] + [slug(q) for q in phrases(10) if len(q) > 2]:
        url = "https://jobicy.com/api/v2/remote-jobs?count=50" + (f"&tag={tag}" if tag else "")
        try:
            listing = fetch(url, tries=2).get("jobs", [])
        except OSError:
            continue
        for j in listing:
            out.append(job("Jobicy", j["jobTitle"], j.get("companyName"), j.get("url"), j.get("pubDate"),
                           j.get("jobGeo"), strip_html(j.get("jobDescription") or j.get("jobExcerpt"))))
    return out


WWR_FEEDS = ["remote-jobs.rss"] + [f"categories/{c}.rss" for c in [
    "remote-programming-jobs", "remote-full-stack-programming-jobs", "remote-back-end-programming-jobs",
    "remote-front-end-programming-jobs", "remote-design-jobs", "remote-devops-sysadmin-jobs",
    "remote-customer-support-jobs", "remote-sales-and-marketing-jobs", "remote-management-and-finance-jobs",
    "remote-product-jobs", "all-other-remote-jobs"]]


def src_wwr(cutoff):
    # The main feed is only the latest 100; the category feeds go further back.
    items = []
    for feed in WWR_FEEDS:
        try:
            items += ET.fromstring(fetch(f"https://weworkremotely.com/{feed}", as_json=False)).iter("item")
        except (OSError, ET.ParseError):
            continue
    out = []
    for it in items:
        raw_title = it.findtext("title") or ""
        company, _, title = raw_title.partition(": ")
        out.append(job("WeWorkRemotely", title or raw_title, company if title else "", it.findtext("link"),
                       it.findtext("pubDate"), it.findtext("region"),
                       (it.findtext("skills") or "") + " " + strip_html(it.findtext("description"))))
    return out


def src_workingnomads(cutoff):
    return [job("WorkingNomads", j["title"], j.get("company_name"), j.get("url"), j.get("pub_date"),
                j.get("location"), (j.get("tags") or "") + " " + strip_html(j.get("description")))
            for j in fetch("https://www.workingnomads.com/api/exposed_jobs/")]


def src_arbeitnow(cutoff):
    out = []
    for page in (1, 2):
        data = fetch(f"https://www.arbeitnow.com/api/job-board-api?page={page}")["data"]
        for j in data:
            if j.get("remote"):
                out.append(job("Arbeitnow", j["title"], j.get("company_name"), j.get("url"), j.get("created_at"),
                               j.get("location"),
                               " ".join(j.get("tags") or []) + " " + strip_html(j.get("description"))))
        if data and parse_time(data[-1]["created_at"]) < cutoff:
            break
    return out


FORUM_SKIP = re.compile(r"\[?for hire\]?|available for|open to (work|remote|opportunit)|guidelines|"
                        r"offering|free trial|i am an?|i'm an?|about the .* category", re.I)


def discourse_jobs(label, base, category, tool):
    """Hiring posts from a Discourse forum category (n8n, Make)."""
    d = fetch(f"{base}/c/{category}.json")
    users = {u["id"]: u["username"] for u in d.get("users", [])}
    out = []
    for t in d["topic_list"]["topics"]:
        if FORUM_SKIP.search(t["title"]):
            continue
        poster = next((users.get(p["user_id"]) for p in t.get("posters", [])
                       if "Original" in (p.get("description") or "")), None)
        remote = "✅ Remote" if re.search(r"remote", t["title"], re.I) else "Likely (forum post)"
        # Forum posts are about the forum's tool by definition; tag the text so a profile listing that tool matches.
        out.append(job(label, t["title"], f"@{poster}" if poster else "",
                       f"{base}/t/{t['slug']}/{t['id']}", t["created_at"],
                       "", f"{tool} " + (t.get("excerpt") or ""), remote=remote))
    return out


def src_n8n_forum(cutoff):
    return discourse_jobs("n8n forum", "https://community.n8n.io", "jobs/13", "n8n")


def src_make_forum(cutoff):
    return discourse_jobs("Make forum", "https://community.make.com", "hire-a-pro/50", "make.com")


def src_freelancer(cutoff):
    """Freelancer.com public project search: freelance gigs, open to any country."""
    seen, out = set(), []
    for q in phrases(20):
        url = ("https://www.freelancer.com/api/projects/0.1/projects/active/?limit=50"
               f"&query={urllib.parse.quote(q)}")
        for p in fetch(url)["result"]["projects"]:
            if p["id"] in seen:
                continue
            seen.add(p["id"])
            b, cur = p.get("budget") or {}, (p.get("currency") or {}).get("code", "")
            if cur == "INR" and EXCLUDES_INDIA:
                continue  # rupee-budget gigs are India-local work
            item = job("Freelancer.com", p["title"], "Freelancer.com client",
                       f"https://www.freelancer.com/projects/{p['seo_url']}", p.get("time_submitted"),
                       "", p.get("preview_description"), remote="✅ Remote (freelance)")
            item.update(verdict="✅ Freelance (any country)",
                        notes=f"Budget {b.get('minimum') or 0:g}-{b.get('maximum') or 0:g} {cur} {p.get('type', '')}")
            out.append(item)
    return out


def src_hn_hiring(cutoff):
    """Top-level comments in this month's Hacker News 'Who is hiring?' thread."""
    stories = fetch("https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=5")["hits"]
    story = next(s for s in stories if s["title"].startswith("Ask HN: Who is hiring"))
    url = (f"https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_{story['objectID']}"
           f"&numericFilters=created_at_i>{int(cutoff.timestamp())}&hitsPerPage=1000")
    out = []
    for c in fetch(url)["hits"]:
        if str(c.get("parent_id")) != story["objectID"]:
            continue  # replies, not job posts
        text = strip_html((c.get("comment_text") or "").replace("<p>", "\n"))
        first = text.strip().split("\n")[0][:200]  # "Company | Role | REMOTE (EU) | ..."
        out.append(job("HN Who's hiring", first, first.split("|")[0].strip(),
                       f"https://news.ycombinator.com/item?id={c['objectID']}", c.get("created_at_i"),
                       first, text))
    return out


def rss_jobs(label, url):
    # Some feeds carry HTML entities (&nbsp;) that XML does not define.
    body = re.sub(r"&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)", "&amp;", fetch(url, as_json=False))
    root = ET.fromstring(body)
    out = []
    for it in root.iter("item"):
        extra = " ".join((el.text or "") for el in it if "location" in el.tag.lower())
        out.append(job(label, it.findtext("title"), "", it.findtext("link"), it.findtext("pubDate"),
                       extra, strip_html(it.findtext("description"))))
    return out


def src_jobspresso(cutoff):
    return rss_jobs("Jobspresso", "https://jobspresso.co/feed/?post_type=job_listing")


def src_nodesk(cutoff):
    return rss_jobs("NoDesk", "https://nodesk.co/remote-jobs/index.xml")


def src_wellfound(cutoff):
    """Wellfound (AngelList) role pages: startup jobs, read from the page's embedded data."""
    out = []
    for role in [slug(q) for q in (P.get("search_phrases") or [])[:8]]:
        try:
            page = fetch(f"https://wellfound.com/role/r/{role}", as_json=False, tries=2)
            m = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', page, re.S)
            state = json.loads(m.group(1))["props"]["pageProps"]["apolloState"]
        except Exception:  # no such role page, or the page changed shape
            continue
        data = state.get("data", state)
        company = {}
        for v in data.values():
            if isinstance(v, dict) and v.get("__typename") == "StartupResult":
                for ref in v.get("highlightedJobListings") or []:
                    company[ref.get("__ref", "").split(":")[-1]] = v.get("name", "")
        for v in data.values():
            if not (isinstance(v, dict) and v.get("__typename") == "JobListingSearchResult" and v.get("remote")):
                continue
            accepted = ", ".join(v.get("acceptedRemoteLocationNames") or [])
            item = job("Wellfound", v["title"], company.get(v["id"], ""),
                       f"https://wellfound.com/jobs/{v['id']}-{v['slug']}", v.get("liveStartAt"),
                       accepted, v.get("description"))
            if not accepted:  # remote, but the post does not say from where
                item["verdict"] = f"⚠️ Check: remote, based in {', '.join(v.get('locationNames') or []) or '?'}"
            out.append(item)
    return out


def src_dailyremote(cutoff):
    """DailyRemote search pages: the job list is in JSON-LD, the age sits in each card."""
    out, now = [], datetime.now(timezone.utc)
    units = {"minute": 60, "hour": 3600, "day": 86400, "week": 604800}
    for q in (P.get("search_phrases") or [])[:4]:
        page = fetch(f"https://dailyremote.com/remote-jobs?search={urllib.parse.quote(q)}", as_json=False)
        for block in re.findall(r'<script type="application/ld\+json">(.*?)</script>', page, re.S):
            data = json.loads(block)
            for el in data.get("itemListElement", []) if isinstance(data, dict) else []:
                path = el["url"].split("dailyremote.com")[-1]
                after = page[page.find(f'href="{path}"'):][:4000]
                age = re.search(r"(\d+)\s+(minute|hour|day|week)s?\s+ago", after)
                posted = now - timedelta(seconds=int(age.group(1)) * units[age.group(2)]) if age else None
                item = job("DailyRemote", html.unescape(el["name"]), "", el["url"],
                           posted.isoformat() if posted else None, "", "")
                item["verdict"] = "⚠️ Check: location not shown in list"
                out.append(item)
    return out


# A few well-known tech companies' careers boards. Fewer posts, so a week's window.
ASHBY_BOARDS = {"zapier": "Zapier", "n8n": "n8n", "claylabs": "Clay", "gumloop": "Gumloop",
                "bubble": "Bubble", "relevanceai": "Relevance AI", "vapi": "Vapi", "attio": "Attio",
                "lemlist": "lemlist", "close": "Close", "airbyte": "Airbyte", "hightouch": "Hightouch",
                "uipath": "UiPath", "langchain": "LangChain", "temporal": "Temporal", "dust": "Dust",
                "elevenlabs": "ElevenLabs", "bland": "Bland AI", "airops": "AirOps", "clickup": "ClickUp",
                "notion": "Notion", "writer": "Writer", "decagon": "Decagon", "sierra": "Sierra"}
GREENHOUSE_BOARDS = {"workato": "Workato", "tines": "Tines", "airtable": "Airtable", "celonis": "Celonis",
                     "smartsheet": "Smartsheet", "intercom": "Intercom", "fivetran": "Fivetran"}
LEVER_BOARDS = {"outreach": "Outreach"}
BOARD_WINDOW = timedelta(days=7)


def src_company_boards(cutoff):
    out, now = [], datetime.now(timezone.utc)
    for slug_, name in ASHBY_BOARDS.items():
        try:
            jobs = fetch(f"https://api.ashbyhq.com/posting-api/job-board/{slug_}", tries=2)["jobs"]
        except OSError:
            continue
        for j in jobs:
            if not (j.get("isRemote") or j.get("workplaceType") == "Remote"):
                continue
            where = ", ".join([j.get("location") or ""] + [s.get("location", "") for s in j.get("secondaryLocations") or []])
            out.append(job(f"{name} careers", j["title"], name, j["jobUrl"], j.get("publishedAt"),
                           where.strip(", "), "", remote="✅ Remote"))
    for slug_, name in GREENHOUSE_BOARDS.items():
        try:
            jobs = fetch(f"https://boards-api.greenhouse.io/v1/boards/{slug_}/jobs", tries=2)["jobs"]
        except OSError:
            continue
        for j in jobs:
            where = (j.get("location") or {}).get("name", "")
            if not re.search(r"remote", f"{where} {j['title']}", re.I):
                continue
            out.append(job(f"{name} careers", j["title"], name, j["absolute_url"],
                           j.get("first_published") or j.get("updated_at"), where, ""))
    for slug_, name in LEVER_BOARDS.items():
        try:
            jobs = fetch(f"https://api.lever.co/v0/postings/{slug_}?mode=json", tries=2)
        except OSError:
            continue
        for j in jobs:
            cats = j.get("categories") or {}
            where = ", ".join(cats.get("allLocations") or [cats.get("location") or ""])
            if j.get("workplaceType") != "remote" and not re.search(r"remote", f"{where} {j['text']}", re.I):
                continue
            out.append(job(f"{name} careers", j["text"], name, j["hostedUrl"],
                           (j.get("createdAt") or 0) / 1000 or None, where, ""))
    for item in out:
        item["cutoff"] = now - BOARD_WINDOW
    return out


# --- LinkedIn (data written by linkedin-runner) -------------------------------

def onsite_city_in(text):
    """The --onsite city named in text, if any."""
    return next((c for c in ONSITE_CITY.split(",") if c.strip() and c.strip().lower() in (text or "").lower()), None)


def _first_num(s):
    m = re.search(r"\d+", (s or "").replace(",", ""))
    return int(m.group(0)) if m else None


def _size_top(s):
    n = re.findall(r"\d+", (s or "").replace(",", ""))
    return int(n[-1]) if n else None


def src_linkedin(cutoff):
    """Jobs saved by `npm run jobs` in linkedin-runner (read-only LinkedIn search)."""
    out = []
    for f in sorted(LINKEDIN_DIR.glob("*.json"))[-2:][::-1]:  # newest first: its copy of a job wins
        for j in json.loads(f.read_text(encoding="utf-8")).get("jobs", []):
            d = j.get("detail") or {}
            applicants = d.get("applicants") or j.get("applicants") or ""
            size = d.get("companySize") or ""
            if MAX_APPLICANTS and (_first_num(applicants) or 0) >= MAX_APPLICANTS:
                LI_SIZE_DROPS["applicants"] += 1
                continue
            if MAX_COMPANY_SIZE and (_size_top(size) or 0) > MAX_COMPANY_SIZE:
                LI_SIZE_DROPS["size"] += 1
                continue
            boss = (d.get("hiring") or [{}])[0]
            item = job("LinkedIn", j["title"], d.get("companyName") or j.get("company"), j["url"],
                       j.get("postedAt") or j.get("foundAt"), j.get("location"), "")
            # A search in your own country already has the right location; a title like
            # "(For USA Tax Firm)" must not drop it. Other countries get the usual check.
            searched = j.get("searchedLocation") or HOME
            where = j.get("location") or ""
            if ONSITE_CITY:
                if not onsite_city_in(where):
                    continue
                kind = re.search(r"\((on-site|hybrid)\)", where, re.I)
                item["remote"] = f"🏢 {kind.group(1).capitalize() if kind else 'Office'}"
                item["verdict"] = f"✅ {where}"
            elif HOME and searched.lower() == HOME.lower():
                item["verdict"] = f"✅ {where or searched}"
            elif KEEP_COUNTRY_JOBS and not location_verdict(where, j["title"])[1]:
                item["verdict"] = one_country_label(where or searched)
            item.update(company_li=d.get("companyLinkedIn") or "", contact=boss.get("name", ""),
                        contact_title=boss.get("title", ""), contact_li=boss.get("url", ""),
                        notes=" · ".join([size or ("size not checked" if MAX_COMPANY_SIZE else ""),
                                          applicants]).strip(" ·"))
            # LinkedIn already searched for your phrases, so a related title is worth a look.
            if RELATED.search(j["title"]):
                item["fallback_match"] = "Weak: related role from LinkedIn search"
            out.append(item)
    return out


HIRING_WORDS = re.compile(
    r"(#?\bhiring\b|\bjoin our team\b|\bopen (role|position)s?\b|\bvacanc|\bjob opening|"
    r"\b(send|share|email) (us )?(your )?(cv|resume)|"
    r"\blooking for (an? )?([\w/+.-]+ ){0,4}(developer|engineer|expert|specialist|freelancer|builder|consultant|"
    r"analyst|designer|manager|writer|marketer|assistant)s?\b)", re.I)
POST_LOCATION = re.compile(r"(?:📍\s*)?\blocation\s*[:\-–]\s*([^\n|]{2,60})", re.I)
POST_AGE = re.compile(r"^(?:\d+\s*(?:mo|[smhdw])|now)\b", re.I)


def post_body(text):
    """Drops the author's headline, connection degree, age and Follow lines above the post."""
    lines = text.split("\n")
    start = next((i + 1 for i, l in enumerate(lines[:8]) if POST_AGE.match(l.strip())), 0)
    rest = lines[start:]
    while rest and re.match(r"^(follow|•.*|\s*)$", rest[0].strip(), re.I):
        rest = rest[1:]
    return "\n".join(rest)


def src_linkedin_posts(cutoff):
    """LinkedIn "hiring" posts saved by `npm run jobs`: worldwide, often with a person or an email."""
    out, seen_bodies = [], set()
    for f in sorted(LINKEDIN_DIR.glob("*.json"))[-2:]:
        for p in json.loads(f.read_text(encoding="utf-8")).get("posts", []):
            text = p.get("text") or ""
            body = post_body(text)
            # Real hiring posts open with it; "…if you're looking for a developer,
            # let's connect" further down is someone selling themselves.
            if not HIRING_WORDS.search(body[:250]):
                continue
            # Reposts ("#copied") of the same ad carry the same words.
            fingerprint = re.sub(r"[^a-z0-9]", "", re.sub(r"#copied", "", body.lower()))[:120]
            if fingerprint in seen_bodies:
                continue
            seen_bodies.add(fingerprint)
            if excluded_place(f"{p.get('jobLocation') or ''} {body[:800]}"):
                continue
            city = onsite_city_in(f"{p.get('jobLocation') or ''} {body}") if ONSITE_CITY else None
            if ONSITE_CITY and not city:
                continue
            title = p.get("jobTitle") or re.sub(r"\s+", " ", body).strip()[:120]
            url = p.get("jobUrl") or p.get("authorUrl")
            if not url:
                continue
            item = job("LinkedIn post", title, p.get("author"), url,
                       p.get("postedAt") or p.get("foundAt"), p.get("jobLocation"), text)
            stated = POST_LOCATION.search(body)
            if stated and not p.get("jobLocation"):
                item["loc"] = re.sub(r"#", "", stated.group(1)).strip()
            mentions = "remote" if re.search(r"\bremote\b|worldwide|anywhere", text, re.I) else "no location"
            if not p.get("jobLocation") and not stated:  # no job attached and no "Location:" line
                item["verdict"] = f"⚠️ Check post ({mentions})"
            elif HIRING_WORDS.search(item["loc"] or ""):  # LinkedIn put the post's headline in the location
                item["loc"], item["verdict"] = "", f"⚠️ Check post ({mentions})"
            elif not location_verdict(item["loc"], title)[1] and HOME_RE.search(body):
                # A street address in your country reads as "not open"; it is home, likely on-site.
                item["verdict"] = f"⚠️ Check: {HOME}, maybe on-site ({item['loc'][:50]})"
            if ONSITE_CITY:
                item["remote"], item["verdict"] = "🏢 Check post", f"⚠️ Check post: mentions {city.strip()}"
                if RELATED.search(title):
                    item["fallback_match"] = "Weak: related hiring post"
            person = not p.get("authorIsCompany")
            item.update(company_li="" if person else (p.get("authorUrl") or ""),
                        contact=p.get("author", "") if person else "",
                        contact_title="Posted the job" if person else "",
                        contact_li=(p.get("authorUrl") or "") if person else "",
                        email=", ".join(p.get("emails") or []),
                        email_by="In the post" if p.get("emails") else "",
                        email_conf="✅ They posted it" if p.get("emails") else "")
            out.append(item)
    return out


# --- Workable + Ashby (--boards) ---------------------------------------------
# Workable has a public search across all its companies; Ashby has none, so its
# boards come from ashby_slugs.txt (company slugs seen in Common Crawl) and each
# board's public posting API is read in turn (about 3,000 boards, ~20 minutes).

def board_item(source, title, company, url, posted, loc, text, remote):
    """A Workable/Ashby job with its own verdict: office at home, open remote, or one-country remote (🌍)."""
    if HOME and HOME_RE.search(loc):
        item = job(source, title, company, url, posted, loc, text, remote="✅ Remote" if remote else "🏢 Office")
        item["verdict"] = f"✅ {loc[:80]}"
    elif remote:
        item = job(source, title, company, url, posted, loc, text)
        verdict, ok = location_verdict(f"Remote, {loc}" if loc else "", title)
        if not ok and not KEEP_COUNTRY_JOBS:
            return None
        item["verdict"] = verdict if ok else one_country_label(loc)
    else:
        return None
    if RELATED.search(title):
        item["fallback_match"] = "Weak: related role"
    return item


def src_workable(cutoff):
    hours = (datetime.now(timezone.utc) - cutoff).total_seconds() / 3600
    days = 1 if hours <= 24 else 7 if hours <= 168 else 30
    scopes = [{"workplace": "remote"}] + ([{"location": HOME}] if HOME else [])
    out, ids = [], set()
    for q in phrases(14):
        for scope in scopes:
            url = "https://jobs.workable.com/api/v1/jobs?" + urllib.parse.urlencode({"query": q, **scope, "day_range": days})
            for j in fetch(url).get("jobs", []):
                if j["id"] in ids:
                    continue
                ids.add(j["id"])
                places = [p for p in j.get("locations") or [] if p != "TELECOMMUTE"]
                item = board_item("Workable", j["title"], (j.get("company") or {}).get("title", ""), j["url"],
                                  j.get("created"), "; ".join(places[:3]), strip_html(j.get("description")),
                                  j.get("workplace") == "remote")
                if item:
                    out.append(item)
    return out


def src_ashby(cutoff):
    from concurrent.futures import ThreadPoolExecutor
    slugs = [s.strip() for s in ASHBY_SLUGS_FILE.read_text(encoding="utf-8").split() if s.strip()]

    def board(slug_):
        try:
            return slug_, fetch(f"https://api.ashbyhq.com/posting-api/job-board/{slug_}", tries=2).get("jobs") or []
        except Exception:
            return slug_, []

    out = []
    with ThreadPoolExecutor(16) as ex:
        for slug_, jobs in ex.map(board, slugs):
            for j in jobs:
                posted = parse_time(j.get("publishedAt"))
                if not posted or posted < cutoff:
                    continue
                loc = ", ".join([j.get("location") or ""] + [s.get("location", "") for s in j.get("secondaryLocations") or []]).strip(", ")
                remote = bool(j.get("isRemote")) or j.get("workplaceType") == "Remote"
                item = board_item("Ashby", j.get("title", ""), slug_, j.get("jobUrl"), j.get("publishedAt"),
                                  loc, j.get("descriptionPlain") or "", remote)
                if item:
                    out.append(item)
    return out


SOURCES = [src_himalayas, src_remotive, src_remoteok, src_jobicy, src_wwr, src_workingnomads,
           src_arbeitnow, src_jobspresso, src_nodesk, src_wellfound, src_dailyremote,
           src_n8n_forum, src_make_forum, src_hn_hiring, src_freelancer, src_company_boards,
           src_linkedin, src_linkedin_posts]


# --- output ----------------------------------------------------------------

def columns():
    return [
        ("Found on", 12), ("Posted (local time)", 17), ("Hours ago", 9), ("Job title", 45),
        ("Company", 24), ("Remote?", 11), (f"Can apply from {HOME or 'your country'}?", 30), ("Match", 28),
        ("Source", 14), ("Job link", 14), ("Company website", 24), ("Company LinkedIn", 24),
        ("Hiring contact", 20), ("Contact title", 20), ("Contact LinkedIn", 20), ("Email", 28),
        ("Email found by", 14), ("Email confidence", 14), ("Status", 13), ("Notes", 30),
    ]


def daily_path(now_local, kind):
    return DAILY_DIR / f"{now_local:%Y-%m-%d %a} - {kind} Jobs.xlsx"


def open_daily(path):
    if path.exists():
        wb = load_workbook(path)
        return wb, wb.active
    wb = Workbook()
    ws = wb.active
    ws.title = "Jobs"
    cols = columns()
    ws.append([c for c, _ in cols])
    for i, (_, width) in enumerate(cols, start=1):
        cell = ws.cell(row=1, column=i)
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor="1F4E78")
        cell.alignment = Alignment(vertical="center", wrap_text=True)
        ws.column_dimensions[cell.column_letter].width = width
    ws.freeze_panes = "A2"
    dv = DataValidation(type="list", formula1='"' + ",".join(STATUSES) + '"', allow_blank=True)
    ws.add_data_validation(dv)
    dv.add("S2:S2000")
    return wb, ws


def write_rows(path, rows, now_local):
    DAILY_DIR.mkdir(exist_ok=True)
    wb, ws = open_daily(path)
    existing = {ws.cell(row=r, column=10).hyperlink.target
                for r in range(2, ws.max_row + 1) if ws.cell(row=r, column=10).hyperlink}
    added = 0
    for j in rows:
        if j["url"] in existing:
            continue
        posted = j["posted"].astimezone(LOCAL_TZ)
        ws.append([now_local.strftime("%d %b %Y"), posted.strftime("%d %b %Y %I:%M %p"),
                   round((now_local - posted).total_seconds() / 3600, 1), j["title"], j["company"],
                   j["remote"], j["verdict"], j["match"], j["source"], "Open job",
                   "", j.get("company_li", ""), j.get("contact", ""), j.get("contact_title", ""),
                   j.get("contact_li", ""), j.get("email", ""), j.get("email_by", ""),
                   j.get("email_conf", ""), "New",
                   "; ".join(filter(None, [j.get("notes"), f"Also listed for {len(j['copies'])} more countries"
                                           if j.get("copies") else ""]))])
        for col in (10, 12, 15):  # job link, company LinkedIn, contact LinkedIn
            cell = ws.cell(row=ws.max_row, column=col)
            target = j["url"] if col == 10 else cell.value
            if target:
                cell.hyperlink = target
                cell.font = Font(color="0563C1", underline="single")
        added += 1
    ws.auto_filter.ref = f"A1:{ws.cell(row=1, column=len(columns())).column_letter}{ws.max_row}"
    wb.save(path)
    return added


def select(collected, cutoff, seen):
    """Relevant, open-to-you, not-yet-seen jobs posted after cutoff."""
    kept, by_url, dropped_loc = [], set(), 0
    for j in collected:
        if not j["url"] or not j["posted"] or j["posted"] < j.get("cutoff", cutoff) or j["url"] in by_url:
            continue
        reason = match_reason(j["title"], j["text"])
        if not reason and j.get("fallback_match") and not TITLE_BLOCK.search(j["title"]):
            reason = j["fallback_match"]
        if STRICT:
            # A hiring post's "title" is its first lines: the senior check looks only at the opening words.
            ok = title_ok(j["title"], head_only=j["source"] == "LinkedIn post")
            reason = f"Strong: '{TITLE_HIT.search(j['title']).group(0)}' in title" if ok else None
        elif reason and SKIP_SENIOR and SENIOR_BLOCK.search(j["title"][:90]):
            reason = None
        if not reason:
            continue
        # The title on its own too: a search in one country can return "… - Remote - <other country>".
        if excluded_place(j["title"]) or excluded_place(f"{j['loc']} {j['title']}"):
            dropped_loc += 1
            continue
        verdict, ok = (j["verdict"], True) if "verdict" in j else location_verdict(j["loc"], j["title"])
        if not ok:
            dropped_loc += 1
            continue
        by_url.add(j["url"])
        if j["url"] in seen:
            continue
        j["match"], j["verdict"] = reason, verdict
        kept.append(j)

    # One row per job: country copies fold into the copy you can best apply to.
    # select() runs again on the same dicts when the window widens, so start clean.
    by_key = {}
    for j in sorted(kept, key=lambda j: not j["verdict"].startswith("✅")):
        j["copies"] = []
        first = by_key.setdefault(job_key(j), j)
        if first is not j:
            first["copies"].append(j["url"])
    return list(by_key.values()), dropped_loc


def rows_in(path):
    return load_workbook(path, read_only=True).active.max_row - 1 if path.exists() else 0


def main():
    ap = argparse.ArgumentParser(description="Collect today's matching jobs into daily/<date> - <label> Jobs.xlsx")
    ap.add_argument("--setup", action="store_true", help="answer a few questions and write profile.json")
    ap.add_argument("--hours", type=float, default=24)
    ap.add_argument("--min", type=int, default=50,
                    help="if the day's file would have fewer jobs, look further back (12h at a time)")
    ap.add_argument("--max-hours", type=float, default=72, help="how far back --min may look")
    ap.add_argument("--fresh", action="store_true", help="ignore jobs seen on earlier runs")
    ap.add_argument("--label", default="", help="file name label, e.g. 'LinkedIn Countries'")
    ap.add_argument("--skip", default="", help="comma-separated sources to leave out, e.g. freelancer,himalayas")
    ap.add_argument("--max-companies", type=int, default=None,
                    help="at most N rows, one job per company (default from profile: one_job_per_company)")
    ap.add_argument("--linkedin-only", action="store_true",
                    help="only LinkedIn jobs + hiring posts, into a separate '<date> - LinkedIn Jobs.xlsx'")
    ap.add_argument("--onsite", nargs="?", const="__home__", default="", metavar="CITIES",
                    help="LinkedIn office/hybrid jobs in your home cities (or the comma-separated CITIES given)")
    ap.add_argument("--boards", action="store_true",
                    help="only Workable + Ashby, into '<date> - Workable & Ashby Jobs.xlsx'")
    ap.add_argument("--strict", action="store_true", default=None, help="title must match (overrides profile)")
    ap.add_argument("--loose", action="store_true", help="also keep description and related-title matches")
    ap.add_argument("--keep-country-jobs", action="store_true", default=None,
                    help="keep remote jobs tied to one country, marked 🌍 (overrides profile)")
    ap.add_argument("--max-applicants", type=int, default=None, metavar="N",
                    help="LinkedIn: drop jobs showing N or more applicants (overrides profile)")
    ap.add_argument("--max-company-size", type=int, default=None, metavar="N",
                    help="LinkedIn: drop companies bigger than N employees (overrides profile)")
    sys.stdout.reconfigure(encoding="utf-8")  # before parse_args: -h prints emoji
    args = ap.parse_args()
    if args.setup:
        setup()
        return
    configure(load_profile())

    global ONSITE_CITY, LINKEDIN_DIR, STRICT, KEEP_COUNTRY_JOBS, MAX_APPLICANTS, MAX_COMPANY_SIZE
    if args.strict:
        STRICT = True
    if args.loose:
        STRICT = False
    if args.keep_country_jobs or args.boards:
        KEEP_COUNTRY_JOBS = True
    if args.max_applicants is not None:
        MAX_APPLICANTS = args.max_applicants
    if args.max_company_size is not None:
        MAX_COMPANY_SIZE = args.max_company_size
    max_companies = args.max_companies if args.max_companies is not None else (1000 if P.get("one_job_per_company") else 0)
    if args.boards:
        args.linkedin_only = True  # no widening; own file and memory below
        args.label = args.label or "Workable & Ashby"
    if args.onsite:
        ONSITE_CITY = ",".join(P.get("home_cities") or []) if args.onsite == "__home__" else args.onsite
        if not ONSITE_CITY:
            sys.exit("--onsite needs home_cities in profile.json (or --onsite \"City1,City2\").")
        LINKEDIN_DIR = ONSITE_DIR
        args.linkedin_only = True
        args.label = args.label or "Onsite"

    DATA_DIR.mkdir(exist_ok=True)
    now = datetime.now(timezone.utc)
    hours = args.hours
    cutoff = now - timedelta(hours=hours)
    seen_file = (BOARDS_SEEN_FILE if args.boards else ONSITE_SEEN_FILE if args.onsite
                 else SEEN_LINKEDIN_FILE if args.linkedin_only else SEEN_FILE)
    seen = set() if args.fresh or not seen_file.exists() else set(json.loads(seen_file.read_text()))
    # The main file also skips jobs already shown in a LinkedIn-only file (not the other way round:
    # the LinkedIn file should hold every LinkedIn job), without adding them to its own memory.
    shown_elsewhere = (set() if args.fresh or args.linkedin_only or not SEEN_LINKEDIN_FILE.exists()
                       else set(json.loads(SEEN_LINKEDIN_FILE.read_text())))
    sources = ([src_workable, src_ashby] if args.boards
               else [src_linkedin, src_linkedin_posts] if args.linkedin_only else SOURCES)
    skip = {s.strip().lower() for s in args.skip.split(",") if s.strip()}
    if not (P.get("linkedin") or {}).get("enabled", True):
        skip |= {"linkedin", "linkedin_posts"}
    sources = [s for s in sources if s.__name__[4:] not in skip]

    collected, errors = [], []
    for src in sources:
        try:
            got = src(cutoff)
            collected += got
            oldest = min((j["posted"] for j in got if j["posted"]), default=None)
            span = f"back to {(now - oldest).total_seconds() / 3600:.0f}h ago" if oldest else ""
            print(f"  {src.__name__[4:]:<14} {len(got):>4} jobs fetched {span}", flush=True)
        except Exception as e:
            errors.append(f"{src.__name__[4:]}: {type(e).__name__}: {e}")
            print(f"  {src.__name__[4:]:<14} FAILED ({type(e).__name__})", flush=True)

    now_local = now.astimezone(LOCAL_TZ)
    path = daily_path(now_local, args.label or ("LinkedIn" if args.linkedin_only else "All Sources"))
    already = rows_in(path)
    kept, dropped_loc = select(collected, cutoff, seen | shown_elsewhere)
    # Not enough for the day: widen the window. Only Himalayas pages by date;
    # the other sources already returned everything they list.
    while not args.linkedin_only and "himalayas" not in skip and already + len(kept) < args.min and hours < args.max_hours:
        hours = min(hours + 12, args.max_hours)
        cutoff = now - timedelta(hours=hours)
        try:
            collected += src_himalayas(cutoff)
        except Exception as e:
            errors.append(f"himalayas (widening): {type(e).__name__}: {e}")
        kept, dropped_loc = select(collected, cutoff, seen | shown_elsewhere)
        print(f"  widened to {hours:g}h: {already + len(kept)} jobs for today", flush=True)

    # Open-to-you and strong matches first, newest first within each.
    kept.sort(key=lambda j: (not j["verdict"].startswith("✅"), not j["match"].startswith("Strong"),
                             -j["posted"].timestamp()))
    if max_companies:  # best-ranked job per company; the rest stay unseen for a later run
        firsts = {}
        for j in kept:
            firsts.setdefault((j["company"] or j["url"]).strip().lower(), j)
        kept = list(firsts.values())[:max_companies]
    added = write_rows(path, kept, now_local)
    shown = {j["url"] for j in kept} | {u for j in kept for u in j.get("copies", [])}
    seen_file.write_text(json.dumps(sorted(seen | shown)))

    total = rows_in(path)
    print(f"\nWindow: last {hours:g}h | relevant but region-locked (dropped): {dropped_loc}")
    if MAX_APPLICANTS or MAX_COMPANY_SIZE:
        print(f"LinkedIn dropped: {LI_SIZE_DROPS['applicants']} with {MAX_APPLICANTS or '-'}+ applicants, "
              f"{LI_SIZE_DROPS['size']} from companies over {MAX_COMPANY_SIZE or '-'} employees")
    short = total < args.min and not args.linkedin_only
    print(f"Jobs in today's file: {total}" + (f" (target {args.min} not reached within {args.max_hours:g}h)" if short else ""))
    print(f"New jobs added: {added}")
    print(f"File: {path}")
    for j in kept:
        print(f"  [{j['source']}] {j['title']} | {j['company']} | {j['verdict']} | {j['match']}")
    if errors:
        print("\nSource errors:\n  " + "\n  ".join(errors))


if __name__ == "__main__":
    main()
