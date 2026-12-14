// Job Radar Autofill — fills job application forms from config/profile.json via the local Job Radar server.
// Rules: only fills EMPTY fields, never ticks consent checkboxes, never touches passwords/captchas/IDs,
// never clicks Submit. Anything it can't answer confidently is outlined orange for you.
(() => {
  if (window.__jobRadarAutofill) {
    if (window.__jobRadarManual) { window.__jobRadarManual = false; window.__jobRadarAutofill.run(true); }
    return;
  }

  // ---------------------------------------------------------------- where to run automatically
  const ATS_HOSTS = [
    'greenhouse.io', 'lever.co', 'ashbyhq.com', 'myworkdayjobs.com', 'myworkdaysite.com', 'smartrecruiters.com',
    'workable.com', 'freshteam.com', 'keka.com', 'darwinbox.in', 'darwinbox.com', 'zohorecruit.com', 'zohorecruit.in',
    'recruitee.com', 'breezy.hr', 'bamboohr.com', 'teamtailor.com', 'jobvite.com', 'icims.com', 'successfactors.com',
    'successfactors.eu', 'taleo.net', 'turbohire.co', 'applytojob.com', 'rippling-ats.com', 'ats.rippling.com',
    'pinpointhq.com', 'personio.de', 'personio.com', 'oraclecloud.com', 'hirist.tech', 'instahyre.com', 'cutshort.io',
    'wellfound.com', 'superset.com', 'zwayam.com', 'peoplestrong.com', 'kekahire.com', 'jobs.gem.com',
  ];
  const host = location.hostname;
  const KNOWN_ATS = ATS_HOSTS.some((h) => host === h || host.endsWith('.' + h)) ||
    (host === 'docs.google.com' && location.pathname.startsWith('/forms/'));
  const RECENT_CLICK_MIN = 45; // on other sites, auto-fill only this soon after you pressed Apply in Job Radar

  // ---------------------------------------------------------------- helpers
  const norm = (s) => String(s ?? '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_\-\[\]().:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const lakh = (n) => +(n / 1e5).toFixed(2);
  const send = (msg) => new Promise((res) => {
    try { chrome.runtime.sendMessage(msg, (r) => res(r ?? { ok: false, error: chrome.runtime.lastError?.message })); }
    catch (e) { res({ ok: false, error: String(e) }); } // extension reloaded → stale script
  });

  const visible = (el) => {
    if (el.type === 'file') return true; // upload inputs are usually hidden behind a styled button
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const isEmpty = (el) => {
    if (el.type === 'file') return !el.files?.length;
    if (el.tagName === 'SELECT') return el.selectedIndex <= 0 || !el.value || /^(select|choose|--|please)/i.test(el.options[el.selectedIndex]?.text ?? '');
    return !String(el.value ?? '').trim();
  };
  const isRequired = (el, label) => el.required || el.getAttribute('aria-required') === 'true' || /\*\s*$|\*|\brequired\b/.test(label);

  /** Text of the smallest ancestor that wraps only this field — usually its question/label. */
  function containerText(el, groupName) {
    let best = '';
    let n = el.parentElement;
    for (let i = 0; i < 6 && n && n !== document.body; i++, n = n.parentElement) {
      const fields = [...n.querySelectorAll('input:not([type=hidden]), select, textarea')]
        .filter((f) => !(groupName && f.type === 'radio' && f.name === groupName));
      if (fields.length > (groupName ? 0 : 1)) break;
      const t = (n.innerText || '').trim();
      if (t) best = t;
    }
    return best.slice(0, 300);
  }

  /** { label: human text, all: label + attributes } — both normalised. */
  function describe(el) {
    const human = [];
    if (el.id) { try { const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`); if (l) human.push(l.innerText); } catch {} }
    const wrap = el.closest('label'); if (wrap && el.type !== 'radio') human.push(wrap.innerText);
    for (const id of (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)) {
      const n = document.getElementById(id); if (n) human.push(n.innerText);
    }
    if (el.getAttribute('aria-label')) human.push(el.getAttribute('aria-label'));
    if (el.type === 'radio') {
      const fs = el.closest('fieldset')?.querySelector('legend');
      human.length = 0;
      if (fs) human.push(fs.innerText);
      const rg = el.closest('[role=radiogroup]');
      if (rg?.getAttribute('aria-label')) human.push(rg.getAttribute('aria-label'));
      if (rg?.getAttribute('aria-labelledby')) human.push(document.getElementById(rg.getAttribute('aria-labelledby'))?.innerText ?? '');
      if (!human.join('').trim()) human.push(containerText(el, el.name));
    } else if (!human.join('').trim()) {
      human.push(el.placeholder || '', containerText(el));
    }
    const uniq = [...new Set(human.map((t) => String(t || '').replace(/\s+/g, ' ').trim()).filter(Boolean))];
    human.splice(0, human.length, ...uniq);
    const label = norm(human.join(' | '));
    const attrs = norm([el.placeholder, el.name, el.id, el.getAttribute('autocomplete'), el.getAttribute('data-automation-id')].filter(Boolean).join(' '));
    return { label, all: `${label} | ${attrs}`, raw: human.join(' ').replace(/\s+/g, ' ').trim().slice(0, 90) };
  }

  // ---------------------------------------------------------------- value setters (work with React/Vue/Angular)
  function setValue(el, v) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    el.focus({ preventScroll: true });
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    el.blur();
  }

  const numsIn = (t) => [...String(t).replace(/,/g, '').matchAll(/\d+(\.\d+)?/g)].map((m) => +m[0]);
  /** Pick an option whose text covers n: "2-4 years", "3+ years", "3", "Immediate", "1 month"… */
  function numericOptionIndex(texts, n, unit) {
    let best = -1, bestScore = -1;
    texts.forEach((raw, i) => {
      let t = raw.toLowerCase();
      if (unit === 'days') {
        if (/immediate|serving|already/.test(t)) t = '0 days';
        t = t.replace(/(\d+(\.\d+)?)\s*months?/g, (_, x) => `${Math.round(x * 30)} days`).replace(/(\d+)\s*weeks?/g, (_, x) => `${x * 7} days`);
      }
      let ns = numsIn(t);
      if (unit === 'lakh' && ns.some((x) => x > 1000)) ns = ns.map((x) => x / 1e5);
      if (!ns.length) return;
      let score = -1;
      if (ns.length >= 2 && n >= ns[0] && n < ns[1]) score = 4; // "3-5" beats "1-3" for 3
      else if (ns.length >= 2 && n >= ns[0] && n <= ns[1]) score = 3;
      else if (ns.length === 1 && ns[0] === n) score = 3;
      else if (ns.length === 1 && /\+|above|more|over/.test(t) && n >= ns[0]) score = 2;
      else if (ns.length === 1 && /less|below|under|upto|up to/.test(t) && n <= ns[0]) score = 2;
      if (score > bestScore) { bestScore = score; best = i; }
    });
    return bestScore > 0 ? best : -1;
  }

  // ---------------------------------------------------------------- the answers
  let P = null;        // profile
  let JOB = null;      // matched Job Radar job (or null)
  let EXPECTED = null; // { inr, why }

  const isIndiaJob = () => !JOB || ['ahmedabad', 'india', 'remote'].includes(JOB.loc_bucket);
  const OTHER_COUNTRY = /\b(us|usa|u s|united states|america|uk|united kingdom|canada|europe|eu|germany|australia|singapore|uae|dubai|netherlands|ireland|france|japan)\b/;
  const yesNo = (b) => (b ? { text: 'Yes', choose: /^\s*yes\b/i } : { text: 'No', choose: /^\s*no\b/i });

  function money(inr, el, d) {
    if (inr == null) return null; // not set in profile.json → leave for you
    const monthly = /month/.test(d.label) && !/annum|annual|year|lpa/.test(d.label);
    const v = monthly ? Math.round(inr / 12) : inr;
    if (el.tagName === 'SELECT' || el.type === 'radio') return { text: String(lakh(v)), numeric: lakh(inr), unit: 'lakh' };
    if (/lakh|lac\b|lacs|lpa|\bin l\b/.test(d.label)) return { text: String(lakh(v)) };
    if (el.type === 'number' || el.inputMode === 'numeric' || /inr|rupee|₹|amount|numeric|digits|number/.test(d.label) || /\\d|\[0-9\]/.test(el.pattern || '')) return { text: String(v) };
    return { text: monthly ? String(v) : `${lakh(v)} LPA` };
  }

  function phoneValue(el, d) {
    const local = String(P.phone).replace(/\D/g, '');
    const ml = el.maxLength;
    const hasPicker = !!el.closest('.iti, .intl-tel-input, [class*="PhoneInput"], [class*="phone-input"], [class*="phoneInput"]') ||
      [...(el.closest('div,fieldset')?.querySelectorAll('select') ?? [])].some((s) => /\+\s?\d/.test(s.innerText));
    if (hasPicker || (ml >= 10 && ml <= 12) || /10 digit|without (country )?code/.test(d.label)) return { text: local };
    return { text: `${P.phoneCountryCode} ${local}` };
  }

  const GENERIC_EXP_WORDS = /\b(how|many|much|years?|yrs?|months?|of|in|with|on|using|the|a|an|do|does|you|your|have|has|total|overall|relevant|professional|work|working|industry|hands on|commercial|experience|exp|please|enter|specify|mention|number|required|software|development|developer|engineer|engineering|it|field|domain|as|role|this|similar|at least|minimum|approx|approximately|question|yoe|\d+)\b/g;
  function experienceAnswer(el, d) {
    const label = d.label.replace(/[*?|,/]/g, ' ');
    let years = P.totalExperienceYears;
    const skills = Object.keys(P.skillYears || {}).sort((a, b) => b.length - a.length);
    const hit = skills.find((s) => label.includes(norm(s)) || label.includes(norm(s).replace(/\./g, '').replace(/ js$/, '')));
    if (hit) years = P.skillYears[hit];
    else {
      // a specific technology we don't know about → don't guess
      const left = label.replace(GENERIC_EXP_WORDS, ' ').replace(/[^a-z#+]+/g, ' ').trim();
      if (left.length > 2) return null;
    }
    if (/month/.test(label) && !/year/.test(label)) return { text: String(years * 12), numeric: years * 12 };
    return { text: String(years), numeric: years, unit: 'years' };
  }

  const RULES = [
    { k: 'resume', file: true, re: /resume|\bcv\b|curriculum|upload|attach/, not: /cover/ },
    { k: 'expectedCtc', re: /(expect|desir|target|asking|anticipat).{0,30}(ctc|salary|compensation|package|pay|remuneration|lpa)|salary expectation|\bectc\b/,
      val: (el, d) => money(EXPECTED.inr, el, d) },
    { k: 'currentCtc', re: /(current|present|existing|last drawn|fixed|annual).{0,30}(ctc|salary|compensation|package|pay|remuneration)|\bcctc\b|^\W*ctc\W*$/,
      not: /expect|desir/, val: (el, d) => money(P.compensation.currentCtcInr, el, d) },
    { k: 'notice', re: /notice/, val: () => P.noticePeriodDays == null ? null
      : { text: P.noticePeriodDays === 0 ? 'Immediate' : `${P.noticePeriodDays} days`, numeric: P.noticePeriodDays, unit: 'days', numberText: String(P.noticePeriodDays) } },
    { k: 'relocate', re: /relocat/, val: () => P.willingToRelocate == null ? null : yesNo(P.willingToRelocate) },
    { k: 'authorized', re: /authori[sz]ed to work|work authori[sz]ation|eligible to work|right to work|legally (able|allowed|permitted)/,
      val: (el, d) => /india/.test(d.label) ? yesNo(P.authorizedToWorkInIndia) : (!OTHER_COUNTRY.test(d.label) && isIndiaJob() ? yesNo(P.authorizedToWorkInIndia) : null) },
    { k: 'sponsorship', re: /sponsor/,
      val: (el, d) => /india/.test(d.label) || (!OTHER_COUNTRY.test(d.label) && isIndiaJob()) ? yesNo(false) : null },
    { k: 'source', re: /how did you (hear|find|learn|come)|where did you (hear|find|see|learn)|referral source|^\W*source\W*$|source of (application|hire)|heard about/,
      val: () => { const s = JOB?.source === 'linkedin' || !JOB ? P.howDidYouHear : JOB.source; return { text: s, choose: new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }; } },
    { k: 'linkedin', re: /linked\s?in/, val: () => P.linkedin && { text: P.linkedin } },
    { k: 'github', re: /git\s?hub/, val: () => P.github && { text: P.github } },
    { k: 'portfolio', re: /portfolio|personal (web)?site|website|blog|other (link|url)/, val: () => (P.portfolio || P.github) && { text: P.portfolio || P.github } },
    { k: 'firstName', re: /first ?name|given ?name|\bfname\b|forename/, val: () => ({ text: P.firstName }) },
    { k: 'lastName', re: /last ?name|surname|family ?name|\blname\b/, val: () => ({ text: P.lastName }) },
    { k: 'middleName', re: /middle ?name/, val: () => ({ skip: true }) },
    { k: 'email', re: /e ?mail/, type: 'email', not: /refer|recruiter|manager|reference|emergency/, val: () => ({ text: P.email }) },
    { k: 'countryCode', re: /country ?code|dial(ing)? code|calling code|phone code/, val: () => ({ text: P.phoneCountryCode, choose: /\+\s?91\b|india/i }) },
    { k: 'phone', re: /phone|mobile|contact (number|no)|\bcell\b|whats ?app/, type: 'tel', not: /refer|recruiter|manager|reference|emergency|alternat/, val: (el, d) => phoneValue(el, d) },
    { k: 'company', re: /(current|present|recent|latest|last)( or most recent)? (company|employer|organi[sz]ation|workplace)|(company|employer|organi[sz]ation) name/,
      not: /previous|why|reason|refer/, val: () => ({ text: P.currentCompany }) },
    { k: 'title', re: /(current|present|recent|latest)( or most recent)? (job )?(title|role|designation|position)|^\W*(job )?title\W*$|designation/,
      val: () => ({ text: P.currentTitle }) },
    { k: 'experience', re: /experience|how many years|\byoe\b|years of/, not: /describe|tell us|about|share|example|explain|why/,
      val: (el, d) => (el.tagName === 'TEXTAREA' ? null : experienceAnswer(el, d)) },
    { k: 'preferredLocation', re: /preferred (work |job )?location|location preference/,
      val: () => ({ text: JOB?.loc_bucket === 'india' && JOB.location ? JOB.location.split(',')[0] : P.city }) },
    { k: 'city', re: /current (city|location)|^\W*city\W*$|\bcity\b|location|where are you (currently )?(based|located)|residing|based in/,
      not: /relocat|willing|job location|office/, val: (el, d) => ({ text: /city/.test(d.label) ? P.city : `${P.city}, ${P.state}, ${P.country}`, choose: new RegExp(P.city, 'i') }) },
    { k: 'state', re: /\bstate\b|province/, not: /statement/, val: () => ({ text: P.state, choose: new RegExp(`^\\s*${P.state}`, 'i') }) },
    { k: 'country', re: /\bcountry\b|nationality of residence|country of residence/, val: () => ({ text: P.country, choose: /^\s*india\b/i }) },
    { k: 'pincode', re: /pin ?code|\bzip\b|postal/, val: () => P.pincode && { text: String(P.pincode) } },
    { k: 'school', re: /school|university|college|institut/, val: () => ({ text: P.university, choose: new RegExp(P.university.split(' ')[0], 'i') }) },
    { k: 'degree', re: /degree|qualification|education/, not: /year/, val: () => ({ text: P.highestDegree, choose: /b\.?\s?tech|bachelor|b\.?\s?e\b/i }) },
    { k: 'gradYear', re: /graduat|passing year|year of passing|completion year|batch/, val: () => ({ text: String(P.graduationYear), numeric: P.graduationYear }) },
    { k: 'cgpa', re: /\bc?gpa\b|cgpa/, val: () => ({ text: P.cgpa }) },
    { k: 'coverLetter', re: /cover ?letter/, textarea: true,
      val: () => P.coverLetter && { text: P.coverLetter.replaceAll('{{company}}', JOB?.company || 'your').replaceAll('{{title}}', JOB?.title || 'this') } },
    { k: 'fullName', re: /full ?name|your name|^\W*name\W*$|candidate name|applicant name|legal name|^\W*name\b/,
      not: /company|school|universit|refer|manager|father|mother|spouse|emergency|reference|institut|college|recruiter|employer|project|user ?name/,
      val: () => ({ text: `${P.firstName} ${P.lastName}` }) },
  ];
  const IMPORTANT = new Set(['notice', 'relocate', 'experience', 'authorized', 'sponsorship', 'expectedCtc', 'currentCtc']);
  const NEVER = /password|captcha|\botp\b|one time|verification code|security code|\bssn\b|aadhaa?r|\bpan\b|passport|bank|ifsc|account (number|no)|card number|cvv|date of birth|\bdob\b|birth|gender|\bsex\b|\brace\b|ethnic|veteran|disabilit|pronoun|religio|\bcaste\b|marital|signature|search|coupon|promo/;

  // ---------------------------------------------------------------- core
  const touched = new WeakSet();
  const stats = { filled: 0, needs: new Set(), resume: false, combo: 0 };
  let ctx = null;
  let busy = false;
  let resumeDone = false;
  let errorShown = false;

  const OUTLINE_OK = '2px solid #16a34a';
  const OUTLINE_TODO = '2px solid #f59e0b';
  const mark = (el, ok) => {
    const target = el.type === 'radio' || el.type === 'file' ? (el.closest('fieldset, [role=radiogroup], div') || el) : el;
    target.style.outline = ok ? OUTLINE_OK : OUTLINE_TODO;
    target.style.outlineOffset = '2px';
  };

  function collect() {
    const sel = 'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=image]):not([type=reset]):not([type=checkbox]):not([type=password]):not([type=search]), textarea, select';
    return [...document.querySelectorAll(sel)].filter((el) => !touched.has(el) && !el.disabled && !el.readOnly && visible(el));
  }

  function looksLikeApplication(fields) {
    const descs = fields.map((f) => describe(f).all);
    const hasResume = fields.some((f, i) => f.type === 'file' && /resume|cv|curriculum/.test(descs[i]));
    const hasEmail = fields.some((f, i) => f.type === 'email' || /e ?mail/.test(descs[i]));
    const hasName = descs.some((d) => /name/.test(d));
    return hasResume || (hasEmail && hasName && fields.length >= 3);
  }

  function pickJob(recent) {
    if (!recent?.length) return null;
    const hay = `${location.hostname} ${document.title} ${(document.body?.innerText || '').slice(0, 6000)}`.toLowerCase();
    const core = (c) => c.toLowerCase()
      .replace(/\b(the|private|pvt|ltd|limited|inc|llc|llp|technologies|technology|solutions|software|labs|india|corp|corporation|co|group|global|systems|services|digital|consulting)\b|[^a-z0-9 ]/g, ' ')
      .trim().split(/\s+/).find((w) => w.length >= 3);
    const byName = recent.find((j) => { const w = core(j.company || ''); return w && w.length > 2 && hay.includes(w); });
    if (byName) return { job: byName, sure: true };
    const last = recent[0];
    if (Date.now() - Date.parse(last.apply_started_at) < RECENT_CLICK_MIN * 60_000) return { job: last, sure: false };
    return null;
  }

  function expectedFor(job) {
    const e = P.compensation.expectedCtcInr;
    if (job) {
      const pref = ['ahmedabad', 'remote'].includes(job.loc_bucket);
      return { inr: pref ? e.ahmedabadOrRemote : e.elsewhere, why: pref ? `job is ${job.loc_bucket === 'remote' ? 'remote' : 'in Ahmedabad'}` : 'job is outside Ahmedabad' };
    }
    const text = (document.body?.innerText || '').slice(0, 20000).toLowerCase();
    const pref = /ahmedabad|gandhinagar|\bremote\b|work from home/.test(text);
    return { inr: pref ? e.ahmedabadOrRemote : e.elsewhere, why: pref ? 'page mentions Ahmedabad/remote (no Job Radar job matched)' : 'no Ahmedabad/remote mention (no Job Radar job matched)' };
  }

  async function attachResume(el) {
    if (resumeDone || !P.resumeName) return false;
    const r = await send({ type: 'resume' });
    if (!r?.ok) { stats.needs.add('Resume (' + (r?.error || 'not available') + ')'); return false; }
    const bin = atob(r.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const file = new File([bytes], r.name, { type: 'application/pdf' });
    const dt = new DataTransfer();
    dt.items.add(file);
    el.files = dt.files;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    resumeDone = true;
    return true;
  }

  function radioGroups(fields) {
    const groups = new Map();
    for (const el of fields) if (el.type === 'radio' && el.name) (groups.get(el.name) ?? groups.set(el.name, []).get(el.name)).push(el);
    return groups;
  }
  const radioLabel = (r) => norm((r.id && document.querySelector(`label[for="${CSS.escape(r.id)}"]`)?.innerText) || r.closest('label')?.innerText || r.value);

  function answerFor(el, d) {
    if (NEVER.test(d.label) || NEVER.test(d.all)) return { rule: null };
    for (const rule of RULES) {
      if (!!rule.file !== (el.type === 'file')) continue;
      if (rule.textarea && el.tagName !== 'TEXTAREA') continue;
      const typeHit = rule.type && el.type === rule.type;
      if (!typeHit && !(rule.re.test(d.label) || (!d.label && rule.re.test(d.all)) || (rule.k !== 'experience' && rule.re.test(d.all)))) continue;
      if (rule.not && rule.not.test(d.label)) continue;
      return { rule, ans: rule.file ? { file: true } : rule.val(el, d) };
    }
    return { rule: null };
  }

  function applySelect(el, ans) {
    const opts = [...el.options];
    const texts = opts.map((o) => o.text.trim());
    let idx = -1;
    if (ans.numeric != null) idx = numericOptionIndex(texts, ans.numeric, ans.unit);
    if (idx < 0 && ans.choose) idx = texts.findIndex((t, i) => i > 0 || opts[0].value ? ans.choose.test(t) : false);
    if (idx < 0) idx = texts.findIndex((t) => t.toLowerCase() === String(ans.text).toLowerCase());
    if (idx < 0) return false;
    setValue(el, opts[idx].value);
    return true;
  }

  async function fill(fields) {
    // resume first: sites like Lever parse it and may prefill other fields
    for (const el of fields.filter((f) => f.type === 'file')) {
      touched.add(el);
      const d = describe(el);
      if (NEVER.test(d.label)) continue;
      const onlyFile = fields.filter((f) => f.type === 'file').length === 1;
      if (!/cover/.test(d.all) && (/resume|\bcv\b|curriculum/.test(d.all) || onlyFile) && isEmpty(el)) {
        if (await attachResume(el)) { stats.resume = true; mark(el, true); }
      }
    }
    if (stats.resume) await new Promise((r) => setTimeout(r, 1200));

    for (const [, group] of radioGroups(fields)) {
      group.forEach((r) => touched.add(r));
      if (group.some((r) => r.checked)) continue;
      const d = describe(group[0]);
      const { rule, ans } = answerFor(group[0], d);
      if (!rule || !ans || ans.skip) { if (rule || isRequired(group[0], d.label)) { stats.needs.add(d.raw || 'question'); mark(group[0], false); } continue; }
      const labels = group.map(radioLabel);
      let i = ans.numeric != null ? numericOptionIndex(labels, ans.numeric, ans.unit) : -1;
      if (i < 0 && ans.choose) i = labels.findIndex((t) => ans.choose.test(t));
      if (i < 0) i = labels.findIndex((t) => t === norm(ans.text));
      if (i < 0) { stats.needs.add(d.raw); mark(group[0], false); continue; }
      group[i].click();
      stats.filled++;
      mark(group[i], true);
    }

    for (const el of fields) {
      if (touched.has(el) || el.type === 'radio') continue;
      touched.add(el);
      const d = describe(el);
      if (!isEmpty(el)) continue;
      if (!d.raw && !el.name && !el.id) continue; // unlabeled helper inputs inside custom widgets
      const { rule, ans } = answerFor(el, d);
      if (!rule) { if (d.raw && isRequired(el, d.label)) { stats.needs.add(d.raw); mark(el, false); } continue; }
      if (!ans || ans.skip) {
        // no value in the profile: flag it only when the form needs it (optional GitHub/portfolio stay quiet)
        if (!ans?.skip && (isRequired(el, d.label) || IMPORTANT.has(rule.k))) { stats.needs.add(d.raw || rule.k); mark(el, false); }
        continue;
      }
      let ok = false;
      if (el.tagName === 'SELECT') ok = applySelect(el, ans);
      else {
        const text = el.type === 'number' ? String(ans.numberText ?? ans.numeric ?? ans.text).replace(/[^\d.]/g, '') : ans.text;
        if (text) { setValue(el, text); ok = true; }
      }
      const combo = el.getAttribute('role') === 'combobox' || el.getAttribute('aria-autocomplete') === 'list';
      if (ok && combo) { stats.combo++; stats.needs.add(`${d.raw} (pick from the list)`); mark(el, false); continue; }
      if (ok) { stats.filled++; mark(el, true); } else { stats.needs.add(d.raw || rule.k); mark(el, false); }
    }
  }

  async function run(manual = false) {
    if (busy) return;
    const fields = collect();
    if (!fields.length) { if (manual) panel('No empty form fields found on this page (in this frame).'); return; }
    busy = true;
    try {
      if (!ctx?.ok || manual) ctx = await send({ type: 'context', fresh: manual });
      if (!ctx?.ok) {
        if (manual || (KNOWN_ATS && !errorShown)) panel(`⚠ ${esc(ctx?.error || 'Job Radar not reachable')}`);
        errorShown = true;
        if (!KNOWN_ATS && !manual) stopObserving();
        return;
      }
      if (!manual && !ctx.auto) return;
      P = ctx.profile;
      const picked = pickJob(ctx.recent);
      if (!manual && !KNOWN_ATS && !picked) { stopObserving(); return; }
      // later steps of a multi-page form (Workday "My Experience" etc.) don't need to look like the first page
      let continuing = false; try { continuing = !!sessionStorage.getItem('jr.filled'); } catch {}
      if (!manual && !continuing && !looksLikeApplication(fields)) return;
      if (document.querySelector('input[type=password]') && !manual) {
        panel('This looks like a sign-in / sign-up step. Do that yourself, then the form will be filled on the next page.');
        return;
      }
      JOB = picked?.job ?? null;
      EXPECTED = expectedFor(JOB);
      await fill(fields);
      if (stats.filled || stats.resume || stats.needs.size) {
        try { sessionStorage.setItem('jr.filled', JSON.stringify({ jobId: JOB?.id ?? null, at: Date.now() })); } catch {}
        render(picked);
      }
    } finally {
      busy = false;
    }
  }

  // ---------------------------------------------------------------- floating panel (shadow DOM, doesn't inherit page CSS)
  let shadow = null;
  function panel(html, buttons = []) {
    if (!shadow) {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;';
      document.documentElement.appendChild(host);
      shadow = host.attachShadow({ mode: 'open' });
    }
    shadow.innerHTML = `<style>
      .p{font:13px/1.45 system-ui,sans-serif;background:#0f172a;color:#e2e8f0;border-radius:12px;padding:12px 14px;width:320px;max-height:60vh;overflow:auto;box-shadow:0 10px 30px rgba(0,0,0,.35)}
      b{color:#fff} .ok{color:#4ade80} .todo{color:#fbbf24} ul{margin:4px 0 0;padding-left:18px} li{margin:1px 0}
      .row{display:flex;gap:6px;margin-top:10px} button{flex:1;border:0;border-radius:8px;padding:6px 8px;font:inherit;cursor:pointer;background:#1e293b;color:#e2e8f0}
      button.primary{background:#2dd4bf;color:#062a26;font-weight:600} .x{position:absolute;top:6px;right:10px;cursor:pointer;color:#94a3b8;background:none;padding:0;flex:none}
      .muted{color:#94a3b8;font-size:12px}
    </style><div class="p"><button class="x" data-a="close">×</button><b>Job Radar</b><div>${html}</div>
      ${buttons.length ? `<div class="row">${buttons.map((b) => `<button data-a="${b.a}" class="${b.primary ? 'primary' : ''}">${b.label}</button>`).join('')}</div>` : ''}</div>`;
    shadow.querySelectorAll('button[data-a]').forEach((b) => (b.onclick = () => actions[b.dataset.a]?.()));
  }
  const actions = {
    close: () => { if (shadow) shadow.host.remove(); shadow = null; },
    again: () => run(true),
    applied: async () => {
      if (!JOB) return panel('No Job Radar job matched this page — mark it in the dashboard.');
      const r = await send({ type: 'markApplied', jobId: JOB.id });
      panel(r?.ok ? `<span class="ok">✓ Marked “${esc(JOB.title)}” as applied.</span>` : `⚠ ${esc(r?.error)}`);
    },
  };

  function render(picked) {
    const jobLine = JOB
      ? `<div class="muted">${picked.sure ? 'Job' : 'Probably'}: ${esc(JOB.title)} — ${esc(JOB.company)}</div>`
      : '<div class="muted">No matching Job Radar job (click Apply in the dashboard first to link it).</div>';
    const needs = [...stats.needs].slice(0, 12);
    panel(`${jobLine}
      <div class="ok">✓ Filled ${stats.filled} field${stats.filled === 1 ? '' : 's'}${stats.resume ? ' + attached resume' : ''}</div>
      <div class="muted">Expected CTC used: ${lakh(EXPECTED.inr)} LPA (${esc(EXPECTED.why)})</div>
      ${needs.length ? `<div class="todo" style="margin-top:6px">Needs you (orange):</div><ul>${needs.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
      <div class="muted" style="margin-top:6px">Check everything, solve any captcha, then press <b>Submit</b> yourself.</div>`,
      [{ a: 'again', label: 'Fill again' }, { a: 'applied', label: 'Mark applied', primary: true }]);
  }

  // ---------------------------------------------------------------- after Submit: mark applied automatically
  function checkConfirmation() {
    let s; try { s = JSON.parse(sessionStorage.getItem('jr.filled') || 'null'); } catch { return; }
    if (!s?.jobId || Date.now() - s.at > 2 * 3600_000) return;
    const text = (document.body?.innerText || '').slice(0, 5000);
    if (!/thank(s| you) for (applying|your (application|interest))|application (has been |was )?(submitted|received|sent)|we('ve| have) received your application|successfully applied|application complete/i.test(text)) return;
    try { sessionStorage.removeItem('jr.filled'); } catch {}
    send({ type: 'markApplied', jobId: s.jobId }).then((r) => r?.ok && panel('<span class="ok">✓ Application submitted — marked as applied in Job Radar.</span>'));
  }

  // ---------------------------------------------------------------- wiring
  let observer = null;
  let timer = null;
  const schedule = () => { clearTimeout(timer); timer = setTimeout(() => { checkConfirmation(); run(false); }, 800); };
  function stopObserving() { observer?.disconnect(); observer = null; }

  window.__jobRadarAutofill = { run };
  chrome.runtime.onMessage.addListener((msg, _s, reply) => {
    if (msg?.type === 'fill') { run(true); reply({ ok: true }); }
  });

  checkConfirmation();
  if (window.__jobRadarManual) { window.__jobRadarManual = false; run(true); }
  else run(false);
  // SPAs (Workday, Ashby, multi-step forms) render fields later
  observer = new MutationObserver(schedule);
  if (document.body) observer.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => { if (!KNOWN_ATS && !stats.filled) stopObserving(); }, 15 * 60_000);
})();
