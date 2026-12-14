# Job Radar

> Based on [jay-dabhi/job-radar](https://github.com/jay-dabhi/job-radar), adapted for a React / Next.js / Node.js / MERN profile and hosted on Vercel + Neon + GitHub Actions.

Every morning this scans job boards and company career pages, scores each opening against your criteria, and shows the results on a local dashboard where you can save, apply, hide and add notes.

- **Almost no dependencies.** It runs with Node ≥ 23.6 (native TypeScript and `node:sqlite`). Scanning and the dashboard need no `npm install`. Only the optional auto-scan email uses `nodemailer`.
- **Runs on your machine.** It uses a systemd *user* timer, so no sudo. Data is kept in `data/jobs.db`.

## Sources

| Source | How | Posting date |
|---|---|---|
| LinkedIn jobs | Public guest job-search API (no login) | "x hours ago", read from the job page |
| foundit | `middleware/jobsearch` JSON | foundit's own timestamp. Jobs that foundit copies from LinkedIn are checked against LinkedIn's date instead |
| Hirist | `gladiator.hirist.tech` JSON | Exact |
| Himalayas | Public API (remote jobs; worldwide or open to India) | Exact |
| Company career pages | Greenhouse / Lever / Ashby public APIs (~100 companies, edit the list in `config/criteria.json`) | Exact |
| Naukri, LinkedIn posts, Instahyre, Wellfound, Indeed | Blocked by captcha or login → shown in the dashboard as **one-click searches** for the last 24h | — |

## Setup

> Setting this up on a new machine? Follow [SETUP.md](SETUP.md) for the full step-by-step guide.

```bash
cd job-radar
npm run scan                 # one scan now (~4–6 min, mostly polite LinkedIn throttling)
npm run serve                # dashboard → http://localhost:4321

scripts/install.sh 08:00     # daily 08:00 IST scan + always-on dashboard + desktop notification
scripts/uninstall.sh         # remove the timer/service (keeps your data)
```

Useful commands:

```bash
systemctl --user start job-radar-scan.service   # trigger the scheduled scan by hand
systemctl --user list-timers job-radar-scan.timer
tail -f data/scan.log
```

If the laptop is off at 08:00, `Persistent=true` makes the scan run as soon as it boots.

## Hosting on Vercel

The dashboard runs on Vercel; the data lives in Neon Postgres; the scan runs every 30 minutes on GitHub Actions (a scan takes 15–20 minutes, longer than a Vercel function may run).

```
Browser / extension ──► Vercel (public/index.html + /api function, sin1) ──► Neon (job-radar-db) ◄── GitHub Actions (scan every 30 min, "Scan now")
                                                                               ▲
                                                                 your Mac: npm run scan / push-profile
```

**Who sees what:** anyone with the link sees the job list. Your profile, resume, notes, statuses, email settings and every change need the password (`JOB_RADAR_PASSWORD`, in your `.env`), entered with **🔒 Unlock** on the dashboard (kept in that browser only).

**Where settings live**

| Place | What |
|---|---|
| `.env` (your Mac, gitignored) | `DATABASE_URL`, `JOB_RADAR_PASSWORD`, `SMTP_*` |
| GitHub → Settings → Secrets → Actions | `DATABASE_URL`, `SMTP_*`; variable `DASHBOARD_URL` |
| Vercel → job-radar → Settings → Environment Variables | `DATABASE_URL` (from the Neon integration), `JOB_RADAR_PASSWORD`, `SMTP_*`, `GITHUB_REPO`, `GITHUB_TOKEN` |

- **Profile / resume changes:** edit `config/profile.json`, then `npm run push-profile`.
- **Code changes:** `vercel deploy --prod` (or connect the GitHub repo in Vercel → Settings → Git so every push deploys).
- **"Scan now" on the hosted dashboard** needs `GITHUB_TOKEN` on Vercel: a fine-grained token for this repo with **Actions: read and write**.
- **Extension:** popup → *Server* → the Vercel URL + the password.

The scan runs every 30 minutes and emails new A/B jobs when *Auto scan & email* is on. LinkedIn sometimes blocks cloud IPs; running `npm run scan` on your Mac writes to the same database.

## Auto scan & email (cron)

Separate from the manual scan (`npm run scan` / **Scan now** work exactly as before). When it's on, Job Radar scans by itself every *N* minutes while the computer is on and emails you the jobs it found since the last email, as a table with the same fields as the dashboard (score/tier, title, company, location, posted, source + "also on", company type, experience, stack, apply type) and an **Apply ↗** link for each job.

**Set it up from the dashboard:** go to the sidebar → **Auto scan & email** → tick *Scan automatically*, set the interval (15–1440 min, default 60) and the email address, then **Save**. Saving installs or removes the crontab entry for you. Changing the interval later doesn't touch cron at all, because the new value is read on the next tick.

How it decides to scan: cron runs `src/auto.ts` every 5 minutes. It scans only when auto-scan is on, the last *automatic* scan started at least the interval ago (or there hasn't been one yet), no other scan is running, and the internet is reachable. So after a boot or wake from sleep, a scan starts within ~5 minutes if one is overdue, and then repeats every interval while the computer stays on.

- **Send test email** emails the last 24h of matching jobs without scanning. **Scan & email now** runs an automatic scan immediately.
- A job is included when Job Radar first found it since the last email, it was **posted** within the selected window (default last 24h, like the dashboard's filter; boards often surface older posts, so being newly found isn't enough), it's still in your inbox (new/saved), and it's one of the selected tiers (default A + B). Best match first, up to 100 per email. When nothing is new, no email is sent unless you tick *Email even when nothing new*.
- If sending fails, those jobs stay queued for the next email, and the error shows in the panel.

| File | What |
|---|---|
| `.env` | SMTP settings for Nodemailer (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`). Gmail needs an App Password. Gitignored |
| `config/auto.json` | On/off, interval, recipient, tiers (written by the dashboard). Gitignored |
| `data/auto-state.json` | Last auto scan / last email times |
| `data/auto.log` | Auto-scan log |

```bash
npm install                 # once: installs nodemailer (the only dependency, used only for the email)
npm run auto:test-email     # same as the dashboard's test button
npm run auto:now            # scan + email now
crontab -l                  # the entry is tagged "# job-radar-auto"
```

## Applying (autofill extension)

Each job card has an **Apply ↗** button. Badges show where the application happens:

| Badge | What Apply does |
|---|---|
| **Company site** (careers pages) | Opens the employer's form directly; the extension fills it |
| **Company site** (LinkedIn) | Opens the LinkedIn posting → click LinkedIn's *Apply* → the employer's form opens and the extension fills it |
| **Easy Apply** | LinkedIn's own form (LinkedIn prefills it from your profile; the extension doesn't touch LinkedIn) |
| **Apply on board** | Hirist / foundit: apply inside that site with your account there |

**Install once:** Chrome → `chrome://extensions` → turn on *Developer mode* → *Load unpacked* → pick the `extension/` folder.
Chrome warns that it can "read and change data on all websites": it needs this because company career sites can be on any domain.
It only reads forms; your details go nowhere except the form fields on your screen (they're fetched from `localhost:4321`).

**What it does**
- On known ATS sites (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable, Freshteam, Keka, Darwinbox, Zoho Recruit, Google Forms, …) it fills application forms automatically.
- On any other site it fills only if you clicked **Apply** in Job Radar in the last 45 minutes and the page has an application form (a resume upload, or name + email). Otherwise click the extension icon → **Fill this page**.
- Fills only empty fields: name, email, phone (10-digit or +91 depending on the field), resume upload, LinkedIn, current company/title, city, experience (total, or per skill from `skillYears`), notice period, current/expected CTC, education, "how did you hear", work authorisation for India, and a cover letter.
- **Expected CTC** follows the job: ₹8 LPA if the job is in Ahmedabad or remote, ₹9 LPA elsewhere. The amount is written to match the field: `6.24` for "in lakhs", `624000` for INR/number fields, `6.24 LPA` for free text.
- Leaves for you (outlined orange and listed in the panel): anything it can't answer for sure, such as experience in a skill you don't have, US work authorisation, custom questions, "Why us?", and dropdown widgets where you need to pick the typed value.
- Never touches passwords, captchas, OTPs, ID numbers, date of birth, gender/diversity questions or consent checkboxes, and **never clicks Submit**.
- After you submit, the confirmation page ("Thank you for applying") marks the job **Applied** in Job Radar. You can also press **Mark applied** in the panel.

**Your details** live in `config/profile.json` (gitignored). Values set to `null` (notice period, relocation, GitHub, PIN code) are left for you to fill on forms until you set them. Edits apply immediately, with no restart.

## Criteria (`config/criteria.json`)

| Key | Meaning |
|---|---|
| `profile.yearsOfExperience` | Your experience. Postings asking for at most this many years score highest; postings asking for one year more are marked as a stretch |
| `experience.maxMinYears` | Drop postings whose minimum is above this (default 4) |
| `collectWindowHours` / `freshWindowHours` | How far back to collect (48h) / what the dashboard calls "fresh" (24h) |
| `keywords` | Search terms sent to every board |
| `locations` | Primary cities (Ahmedabad/Gandhinagar/GIFT City), remote-India, rest of India |
| `skills.core` / `skills.bonus` | Stack matching. Core skills weigh 6 points each, bonus skills 1 |
| `excludeTitlePatterns` | Regexes that always reject titles (lead/staff roles, mobile, QA, non-dev roles) |
| `otherStackTitlePatterns` | Regexes for other stacks (Java, Python, .NET…). They reject a title only when it doesn't also name Node/Nest/TypeScript/MERN/Express, so "Backend Engineer - Java/Node.js" is kept |
| `companies.product` / `service` / `agencyHints` / `exclude` | Company classification. Put your current employer in `exclude` in the private override (below), not here |

**Private overrides:** keep your name and current employer out of the repo. Put them in `config/criteria.local.json` (gitignored), e.g. `{"profile":{"name":"Your Name"},"companies":{"exclude":["your employer"]}}`, and the same JSON in the `JOB_RADAR_CRITERIA` secret on GitHub and env var on Vercel.
| `sources.*` | Turn sources on/off, and the career-page company slugs |

Edits take effect on the next scan. There's no restart needed for scans; restart the web service to update the "check manually" links: `systemctl --user restart job-radar-web`.

## Scoring (0–100)

| Factor | Points |
|---|---|
| Location: Ahmedabad / Remote / India | 30 / 28 / 12 |
| Company: product / unknown / agency / service | 20 / 10 / 8 / 6 |
| Stack: core × 6 (max 30), bonus (max 8), relevant title +4 | up to 42 |
| Experience: fits / not stated / stretch | 15 / 6 / 6 (−8 if the title says "Senior" and no experience is stated) |
| Freshness: ≤ 6h / ≤ 24h | +5 / +3, measured when Job Radar first found the job |

Tiers: **A** ≥ 70, **B** ≥ 52, **C** otherwise. Jobs are re-scored on every scan, but the freshness bonus stays at what the job earned when first found, so a job doesn't drop a tier just because it got older. Its score still changes if the posting itself changes (e.g. a description adds an experience requirement). When the same role appears on several boards, it's stored once and the dashboard links to the other boards as "also on".

## Layout

```
src/run.ts           scan orchestrator (CLI + used by the server's "Scan now")
src/score.ts         filtering, experience parsing, scoring
src/db.ts            SQLite storage (jobs, runs)
src/server.ts        dashboard + JSON API (binds 127.0.0.1 only)
src/auto.ts          auto scan + email (run by cron); auto-config.ts = settings/crontab, digest.ts = email table, mailer.ts = SMTP
src/sources/*.ts     one adapter per board
public/index.html    dashboard (vanilla JS)
extension/           Chrome extension that fills application forms (load unpacked)
config/profile.json  your applicant details + CTC for autofill
config/auto.json     auto scan & email settings (edited from the dashboard)
scripts/install.sh   systemd user timer + service
```
