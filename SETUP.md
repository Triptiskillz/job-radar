# Running Job Radar on your own machine

This guide takes you from a fresh clone to a working dashboard. For what each feature does, see [README.md](README.md).

## 1. Requirements

| Need | Why |
|---|---|
| **Node.js 23.6 or newer** | Runs the TypeScript files directly and has SQLite built in (`node:sqlite`). Check with `node -v` |
| **Linux** (recommended) | The daily scan uses a systemd user timer, auto-scan uses `crontab`, and desktop alerts use `notify-send`. On macOS or Windows (WSL) the scan and dashboard still work; only the scheduling scripts are Linux-only |
| **Git** | To clone the repo |
| **Google Chrome** (optional) | For the autofill extension |
| **An SMTP account** (optional) | For the auto-scan email, e.g. Gmail with an App Password |

Install Node 23.6+ with [nvm](https://github.com/nvm-sh/nvm) if your system Node is older:

```bash
nvm install 24
nvm use 24
node -v        # must be v23.6.0 or higher
```

## 2. Get the code

```bash
git clone https://github.com/jay-dabhi/job-radar.git
cd job-radar
npm install    # installs nodemailer, which only the email feature uses
```

There is no build step. Node runs the `.ts` files as they are.

## 3. Add your personal config

Your personal files are gitignored, so you create them from the templates in the repo:

```bash
cp config/profile.example.json config/profile.json   # your details for the autofill extension
cp .env.example .env                                   # only if you want the email feature
```

Then edit these files:

### `config/profile.json`
Add your name, contact details, experience, CTC, cover letter, and the **absolute path** to your resume PDF (`resumePath`). Leave a field as `null` if you want to fill it in by hand on each form.

### `config/criteria.json` (committed, so change it for yourself)
This controls what gets scanned and how jobs are scored. At minimum, change:

- `profile.name` and `profile.yearsOfExperience`
- `keywords`: the search terms sent to every job board
- `locations`: your preferred cities and remote options
- `skills.core` / `skills.bonus`: your stack
- `companies.exclude`: put **your current employer** here so its jobs don't show up
- `sources.*`: turn boards on or off, and choose which company career pages (Greenhouse / Lever / Ashby slugs) to check

The README explains every key under **Criteria** and **Scoring**.

### `.env` (optional, email only)
For Gmail, turn on 2-Step Verification, create an [App Password](https://myaccount.google.com/apppasswords), and set:

```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_USER=you@gmail.com
SMTP_PASS=<16-character app password>
MAIL_FROM="Job Radar <you@gmail.com>"
```

## 4. First run

```bash
npm run scan     # first scan: about 4–6 minutes, mostly slow, polite LinkedIn requests
npm run serve    # dashboard at http://localhost:4321
```

The database is created automatically in `data/jobs.db`. The dashboard listens only on `127.0.0.1`, so nobody else on your network can see it.

## 5. Daily scans (optional, Linux)

```bash
scripts/install.sh 08:00     # daily scan at 08:00 IST + dashboard always running after login
scripts/uninstall.sh         # removes both (your data stays)
```

This installs systemd *user* units, so you don't need sudo. The timer uses the `Asia/Kolkata` time zone. If you're in a different zone, change the `OnCalendar=` line in `scripts/install.sh` before you run it.

Useful commands:

```bash
systemctl --user start job-radar-scan.service    # run a scan now
systemctl --user list-timers job-radar-scan.timer
tail -f data/scan.log
```

> The units point to the Node binary you're using when you run `install.sh`. If you change Node versions later (e.g. with nvm), run `install.sh` again.

## 6. Auto-scan and email (optional)

1. Fill in `.env` (step 3) and run `npm install`.
2. Open the dashboard → sidebar → **Auto scan & email** → tick *Scan automatically*, set the interval and your email address → **Save**. Saving adds a `crontab` entry tagged `# job-radar-auto`.
3. Click **Send test email** to check your SMTP settings.

From the command line:

```bash
npm run auto:test-email
npm run auto:now
```

## 7. Autofill extension (optional)

1. Chrome → `chrome://extensions` → turn on **Developer mode**.
2. **Load unpacked** → choose the `extension/` folder.
3. Keep the dashboard running. The extension reads your details from `http://localhost:4321`, which serves your `config/profile.json`.

The extension fills in forms but **never** clicks Submit.

## Troubleshooting

| Problem | Fix |
|---|---|
| `SyntaxError` / `Unknown file extension ".ts"` | Your Node is older than 23.6. Upgrade it |
| `No such built-in module: node:sqlite` | Same cause: upgrade Node |
| Port 4321 is already in use | `PORT=4400 npm run serve`, or stop the other process |
| Extension says the profile can't be loaded | Create `config/profile.json` (step 3) and make sure the dashboard is running |
| Resume isn't attached | `resumePath` in `config/profile.json` must be an absolute path to a file that exists |
| LinkedIn returns few or no results | LinkedIn rate-limits guest requests. Wait a while and scan again; don't lower the throttling delays |
| Email fails with an auth error | Gmail needs an App Password, not your normal password |
