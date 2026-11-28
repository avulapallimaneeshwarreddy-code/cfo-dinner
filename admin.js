/* The CFO Dinner · admin panel (CONTRACT-v3 + v4 approval flow).
 *
 * v4: a status change opens a confirm dialog with a "Send email" checkbox (default on) and calls
 * admin_set_registration_status(p_id, p_status, p_notify); row checkboxes + "Approve selected" call
 * admin_bulk_set_status. The dialog is a native <dialog> (showModal: inert background, Esc closes)
 * with an explicit Tab focus trap and focus returned to the control that opened it.
 *
 * Auth: Supabase Auth magic link (supabase-js v2 from jsDelivr), then admin_* RPCs over
 * PostgREST with the session's access token. All text is inserted with textContent.
 *
 * Modes:
 *   - Live:  config.js has real values.
 *   - Demo:  config.js still has __PLACEHOLDERS__, or the URL has ?demo=1. Uses in-memory
 *            mock data, no network, no auth. Add &screen=signin to preview the sign-in screen.
 *   - Test:  window.__ADMIN_TEST_EMAIL__ is set AND SUPABASE_URL points at localhost/127.0.0.1.
 *            Skips supabase-js and sends `x-test-email` to the local mock PostgREST
 *            (tests/harness/server.js). Ignored for any other SUPABASE_URL.
 */
(function () {
  'use strict';

  // ------------------------------------------------------------------ config & mode
  var CFG = window.APP_CONFIG || {};
  var SUPABASE_URL = String(CFG.SUPABASE_URL || '').replace(/\/+$/, '');
  var ANON_KEY = String(CFG.SUPABASE_ANON_KEY || '');
  var SLUG = CFG.EVENT_SLUG || 'cfo-dinner-blr-2026';
  var params = new URLSearchParams(location.search);
  var isPlaceholder = function (v) { return !v || /__[A-Z0-9_]+__/.test(v); };
  var DEMO = params.get('demo') === '1' || isPlaceholder(SUPABASE_URL) || isPlaceholder(ANON_KEY);
  var IS_LOCAL_API = (function () {
    try { var hn = new URL(SUPABASE_URL).hostname; return hn === 'localhost' || hn === '127.0.0.1'; }
    catch (e) { return false; }
  })();
  var TEST_EMAIL = (!DEMO && IS_LOCAL_API && typeof window.__ADMIN_TEST_EMAIL__ === 'string' &&
                    window.__ADMIN_TEST_EMAIL__) ? window.__ADMIN_TEST_EMAIL__ : null;
  var STATUSES = ['registered', 'confirmed', 'waitlisted', 'declined'];
  // "registered" means awaiting approval since v4, so the panel calls it Pending.
  var STATUS_LABEL = { registered: 'Pending', confirmed: 'Confirmed', waitlisted: 'Waitlist', declined: 'Declined' };
  // What each status change emails the guest (CONTRACT-v4); registered sends nothing.
  var STATUS_EMAIL = {
    confirmed: 'We’ll email them their seat confirmation with a calendar invite.',
    waitlisted: 'We’ll email them that they’re on the waitlist.',
    declined: 'We’ll email them a short, polite note that we couldn’t fit them in.'
  };
  var EMAIL_LABEL = { confirmation: 'Request received', approved: 'Seat confirmed', waitlisted: 'Waitlist',
    declined: 'Declined', reminder: 'Day-of reminder' };
  var EMAIL_STATE = { pending: 'queued', sending: 'sending', sent: 'sent', failed: 'failed' };
  var DESC_MAX = 4000;

  // ------------------------------------------------------------------ tiny DOM helpers
  var $ = function (id) { return document.getElementById(id); };
  function h(tag, props) {
    var el = document.createElement(tag);
    if (props) Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  function setText(id, v) { var el = $(id); if (el) el.textContent = v == null ? '' : String(v); }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }

  // ------------------------------------------------------------------ dates (always IST)
  var IST_MS = 330 * 60000;
  function istParts(iso) {
    var d = new Date(iso);
    if (!iso || isNaN(d)) return null;
    var p = {};
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long',
      year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(d)
      .forEach(function (x) { p[x.type] = x.value; });
    p.monthShort = (p.month || '').slice(0, 3);
    p.time = p.hour + ':' + p.minute + ' ' + String(p.dayPeriod || '').toUpperCase();
    return p;
  }
  function fmtLongDate(iso) { var p = istParts(iso); return p ? p.weekday + ', ' + p.day + ' ' + p.month + ' ' + p.year : ''; }
  function fmtTime(iso) { var p = istParts(iso); return p ? p.time : ''; }
  function fmtShort(iso) { var p = istParts(iso); return p ? p.day + ' ' + p.monthShort + ', ' + p.time : ''; }
  // ISO -> "YYYY-MM-DDTHH:MM" in IST (for <input type=datetime-local>)
  function toIstInput(iso) {
    var d = new Date(iso);
    if (!iso || isNaN(d)) return '';
    return new Date(d.getTime() + IST_MS).toISOString().slice(0, 16);
  }
  // "YYYY-MM-DDTHH:MM[:SS]" (IST wall clock) -> "YYYY-MM-DDTHH:MM:00+05:30"
  function fromIstInput(v) {
    if (!v) return null;
    var m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(v);
    return m ? m[1] + 'T' + m[2] + ':00+05:30' : null;
  }
  function istStamp(iso) { // "2026-11-28 19:59" (IST), sortable, for CSV
    var d = new Date(iso);
    if (!iso || isNaN(d)) return '';
    return new Date(d.getTime() + IST_MS).toISOString().slice(0, 16).replace('T', ' ');
  }
  function whenLine(ev) {
    if (!ev || !ev.starts_at) return '';
    var s = fmtLongDate(ev.starts_at) + ' · ' + fmtTime(ev.starts_at);
    if (ev.ends_at) s += ' – ' + fmtTime(ev.ends_at);
    return s + ' IST';
  }

  // ------------------------------------------------------------------ API
  function ApiError(status, message, code) { this.status = status; this.message = message; this.code = code; }
  ApiError.prototype = Object.create(Error.prototype);

  var sb = null; // supabase-js client (live mode only)

  async function accessToken() {
    if (!sb) return ANON_KEY;
    var r = await sb.auth.getSession();
    return (r.data && r.data.session && r.data.session.access_token) || ANON_KEY;
  }

  async function rpc(fn, args, retried) {
    if (DEMO) return Demo.rpc(fn, args || {});
    var headers = { 'content-type': 'application/json', accept: 'application/json', apikey: ANON_KEY };
    if (TEST_EMAIL) {
      headers.authorization = 'Bearer ' + ANON_KEY;
      headers['x-test-email'] = TEST_EMAIL;
    } else {
      headers.authorization = 'Bearer ' + (await accessToken());
    }
    var res;
    try {
      res = await fetch(SUPABASE_URL + '/rest/v1/rpc/' + fn, { method: 'POST', headers: headers, body: JSON.stringify(args || {}) });
    } catch (e) {
      throw new ApiError(0, 'Couldn’t reach the server. Check your connection and try again.', 'network');
    }
    var text = await res.text();
    var body = null;
    try { body = text ? JSON.parse(text) : null; } catch (e) { body = null; }
    if (res.ok) return body;
    // An expired access token: refresh once and retry.
    if (res.status === 401 && sb && !retried && body && /jwt|token/i.test(String(body.message || '') + String(body.code || ''))) {
      try { await sb.auth.refreshSession(); } catch (e) { /* fall through */ }
      return rpc(fn, args, true);
    }
    throw new ApiError(res.status, (body && body.message) || ('Request failed (' + res.status + ')'), body && body.code);
  }
  function isForbidden(e) { return e && (e.status === 401 || e.status === 403 || e.message === 'forbidden'); }

  // ------------------------------------------------------------------ screens
  var SCREENS = ['screen-loading', 'screen-signin', 'screen-sent', 'screen-denied', 'screen-error', 'screen-dash'];
  function show(id) {
    SCREENS.forEach(function (s) { $(s).hidden = s !== id; });
    var inDash = id === 'screen-dash';
    $('tabs').hidden = !inDash;
    $('me').hidden = !(inDash || id === 'screen-denied');
    document.body.setAttribute('data-screen', id.replace('screen-', ''));
  }
  function fatal(msg) { setText('fatal-msg', msg); show('screen-error'); }

  // ------------------------------------------------------------------ auth flow
  var started = false;

  async function boot() {
    if (DEMO) $('demo-pill').hidden = false;
    if (DEMO || TEST_EMAIL) {
      if (params.get('screen') === 'signin') return showSignin();
      return afterSignIn(DEMO ? 'maneeshwar.r@volopay.co' : TEST_EMAIL);
    }
    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
      return fatal('Couldn’t load the sign-in library. Check your connection, turn off content blockers for this page, and reload.');
    }
    // Errors from an expired / used magic link come back in the hash or query string.
    var hp = new URLSearchParams(location.hash.replace(/^#/, ''));
    var linkError = hp.get('error_description') || params.get('error_description');
    sb = window.supabase.createClient(SUPABASE_URL, ANON_KEY, {
      auth: { flowType: 'implicit', detectSessionInUrl: true, persistSession: true, autoRefreshToken: true,
              storageKey: 'cfo-dinner-admin-auth' }
    });
    var r;
    try { r = await sb.auth.getSession(); } catch (e) { r = { data: { session: null } }; }
    if (/access_token|error_description|refresh_token|[?&]code=/.test(location.hash + location.search)) {
      history.replaceState(null, '', location.pathname);
    }
    sb.auth.onAuthStateChange(function (event, session) {
      if (event === 'SIGNED_OUT') { started = false; showSignin(); }
      else if (event === 'SIGNED_IN' && session && !started) { afterSignIn(session.user && session.user.email); }
    });
    var session = r && r.data && r.data.session;
    if (session) return afterSignIn(session.user && session.user.email);
    showSignin(linkError ? friendlyLinkError(linkError) : '');
  }

  function friendlyLinkError(msg) {
    if (/expired|invalid/i.test(msg)) return 'That sign-in link has expired or was already used. Send a new one.';
    return msg;
  }

  function showSignin(err) {
    show('screen-signin');
    var e = $('signin-err');
    e.hidden = !err; e.textContent = err || '';
    $('signin-email').setAttribute('aria-invalid', err ? 'true' : 'false');
  }

  async function onSignin(ev) {
    ev.preventDefault();
    var input = $('signin-email');
    var email = input.value.trim().toLowerCase();
    var btn = $('signin-btn');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      showSignin('Enter a valid email address.');
      input.focus();
      return;
    }
    if (DEMO || TEST_EMAIL) { setText('sent-email', email); show('screen-sent'); return; }
    btn.disabled = true; btn.classList.add('is-busy');
    try {
      var r = await sb.auth.signInWithOtp({
        email: email,
        options: { emailRedirectTo: location.origin + location.pathname }
      });
      if (r.error) throw r.error;
      setText('sent-email', email);
      show('screen-sent');
      $('sent-back').focus();
    } catch (e) {
      var msg = (e && e.message) || 'Couldn’t send the link.';
      if ((e && e.status === 429) || /rate limit|too many/i.test(msg)) msg = 'Too many sign-in emails were requested. Wait a few minutes and try again.';
      showSignin(msg);
    } finally {
      btn.disabled = false; btn.classList.remove('is-busy');
    }
  }

  async function signOut() {
    started = false;
    if (sb) { try { await sb.auth.signOut({ scope: 'local' }); } catch (e) { /* ignore */ } }
    state.dirty = false;
    showSignin();
    $('signin-email').focus();
  }

  async function afterSignIn(email) {
    started = true;
    show('screen-loading');
    var me;
    try { me = await rpc('admin_me', {}); }
    catch (e) {
      started = false;
      if (isForbidden(e)) return showSignin('Your session has expired. Sign in again.');
      return fatal(e.message);
    }
    var who = (me && me.email) || email || '';
    setText('me-email', who);
    if (!me || !me.is_admin) {
      setText('denied-email', who || 'this account');
      show('screen-denied');
      return;
    }
    try { await loadAll(); }
    catch (e) {
      if (isForbidden(e)) { setText('denied-email', who); return show('screen-denied'); }
      return fatal(e.message);
    }
    show('screen-dash');
    var initial = location.hash.replace('#', '');
    selectTab(TABS.indexOf(initial) >= 0 ? initial : 'overview', false);
  }

  // ------------------------------------------------------------------ data
  var state = { event: null, stats: null, guests: [], refs: [], dirty: false, loadedAt: null };

  async function loadAll() {
    var res = await Promise.all([
      rpc('admin_get_event', { p_slug: SLUG }),
      rpc('admin_stats', { p_slug: SLUG }),
      rpc('admin_list_registrations', { p_slug: SLUG }),
      rpc('admin_list_referrals', { p_slug: SLUG })
    ]);
    if (!res[0]) throw new ApiError(404, 'Event “' + SLUG + '” was not found in the database.');
    state.event = res[0]; state.stats = res[1]; state.guests = res[2] || []; state.refs = res[3] || [];
    state.loadedAt = new Date();
    renderOverview(); fillForm(state.event); renderGuests(); renderRefs();
  }
  async function refreshStats() {
    try {
      state.stats = await rpc('admin_stats', { p_slug: SLUG });
      state.loadedAt = new Date();
      renderOverview();
    } catch (e) { /* keep the last numbers */ }
  }

  // ------------------------------------------------------------------ tabs
  var TABS = ['overview', 'event', 'guests', 'referrals'];
  function selectTab(name, focus) {
    TABS.forEach(function (t) {
      var on = t === name;
      var tab = $('tab-' + t);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
      $('panel-' + t).hidden = !on;
    });
    if (focus) $('tab-' + name).focus();
    history.replaceState(null, '', location.pathname + location.search + '#' + name);
    if (name === 'overview' && state.event) refreshStats();
    window.scrollTo(0, 0);
  }
  function onTabKey(e) {
    var i = TABS.indexOf(e.target.getAttribute('data-tab'));
    if (i < 0) return;
    var n = null;
    if (e.key === 'ArrowRight') n = (i + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') n = (i - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') n = 0;
    else if (e.key === 'End') n = TABS.length - 1;
    if (n === null) return;
    e.preventDefault();
    selectTab(TABS[n], true);
  }

  // ------------------------------------------------------------------ overview
  function n(v) { return typeof v === 'number' ? v.toLocaleString('en-IN') : '–'; }
  function renderOverview() {
    var ev = state.event || {}, s = state.stats || {};
    var reg = s.registrations || {}, diet = s.diet || {}, alc = s.alcohol || {}, ref = s.referrals || {}, out = s.outbox || {};
    setText('ov-name', ev.name || 'The CFO Dinner');
    setText('ov-when', whenLine(ev));
    setText('ov-where', [ev.venue, ev.city].filter(Boolean).join(' · '));
    var pill = $('ov-open');
    pill.textContent = ev.is_open ? 'Registrations open' : 'Registrations closed';
    pill.className = 'state-pill ' + (ev.is_open ? 'is-open' : 'is-closed');

    setText('st-total', n(reg.total));
    var pend = typeof s.pending_approval === 'number' ? s.pending_approval : reg.registered;
    setText('st-pending', n(pend));
    $('tile-pending').classList.toggle('is-alert', (pend || 0) > 0);
    setText('st-confirmed', n(reg.confirmed));
    setText('st-waitlisted', n(reg.waitlisted));
    setText('st-declined', n(reg.declined));
    setText('st-veg', n(diet.veg));
    setText('st-nonveg', n(diet.non_veg));
    setText('st-alc-yes', n(alc.yes));
    setText('st-alc-no', n(alc.no));
    // Cumulative funnel: an opened invite was sent; a joined invite was opened.
    var joined = ref.registered || 0, opened = (ref.opened || 0) + joined, sent = (ref.sent || 0) + opened;
    setText('st-ref-sent', n(s.referrals ? sent : null));
    setText('st-ref-opened', n(s.referrals ? opened : null));
    setText('st-ref-joined', n(s.referrals ? joined : null));
    setText('st-mail-pending', n(typeof out.pending === 'number' ? out.pending + (out.sending || 0) : null));
    setText('st-mail-failed', n(out.failed));
    $('tile-mail-failed').classList.toggle('is-alert', (out.failed || 0) > 0);
    var rem = s.reminders || null;
    setText('st-rem-sent', n(rem ? rem.sent : null));
    setText('st-rem-note', !rem ? '' : rem.queued ? 'of ' + rem.queued + ' queued' + (rem.failed ? ' · ' + rem.failed + ' failed' : '')
      : 'Due 10:30 AM, event day');
    $('tile-reminders').classList.toggle('is-alert', !!(rem && rem.failed));

    var cap = ev.capacity, wrap = $('ov-meter-wrap');
    if (typeof cap === 'number' && cap > 0) {
      var taken = s.seats_taken || 0, pct = Math.min(100, Math.round(taken / cap * 100));
      wrap.hidden = false;
      $('ov-meter-fill').style.width = pct + '%';
      var m = $('ov-meter');
      m.setAttribute('aria-valuemax', String(cap)); m.setAttribute('aria-valuenow', String(taken));
      setText('ov-meter-label', taken + ' of ' + cap + ' seats taken' + (taken >= cap ? ' · new guests are waitlisted' : ''));
    } else {
      wrap.hidden = true;
    }
    setText('ov-updated', state.loadedAt ? 'Updated ' + fmtTime(state.loadedAt.toISOString()) + ' IST' : '');
  }

  // ------------------------------------------------------------------ event form
  var TEXT_FIELDS = ['name', 'tagline', 'description', 'venue', 'venue_address', 'city', 'map_url',
                     'dress_code', 'contact_email', 'contact_phone'];
  var ALL_FIELDS = TEXT_FIELDS.concat(['starts_at', 'ends_at', 'capacity', 'is_open']);
  var LABELS = { name: 'Event name', tagline: 'Tagline', description: 'Description', venue: 'Venue name',
    venue_address: 'Address', city: 'City', map_url: 'Map link', dress_code: 'Dress code',
    contact_email: 'Email', contact_phone: 'Phone', starts_at: 'Starts', ends_at: 'Ends', capacity: 'Capacity',
    is_open: 'Registrations open' };
  var saveTimer = null;

  function field(k) { return $('f-' + k); }
  function originalFormValue(ev, k) {
    if (k === 'starts_at' || k === 'ends_at') return toIstInput(ev[k]);
    if (k === 'capacity') return ev.capacity == null ? '' : String(ev.capacity);
    if (k === 'is_open') return !!ev.is_open;
    return ev[k] == null ? '' : String(ev[k]);
  }
  function currentFormValue(k) {
    var el = field(k);
    if (k === 'is_open') return el.checked;
    if (k === 'description') return el.value.replace(/\r\n?/g, '\n');
    return el.value;
  }
  function fillForm(ev) {
    ALL_FIELDS.forEach(function (k) {
      var v = originalFormValue(ev, k);
      if (k === 'is_open') field(k).checked = v; else field(k).value = v;
    });
    clearErrors();
    updateCount(); updateWhenPreview();
    setDirty(false);
  }
  function buildPatch() {
    var ev = state.event, patch = {};
    ALL_FIELDS.forEach(function (k) {
      var cur = currentFormValue(k), orig = originalFormValue(ev, k);
      var same = k === 'is_open' ? cur === orig
        : (k === 'description' ? cur.trim() === orig.trim() : String(cur).trim() === String(orig).trim());
      if (same) return;
      if (k === 'is_open') patch[k] = cur;
      else if (k === 'starts_at' || k === 'ends_at') patch[k] = fromIstInput(cur);
      else if (k === 'capacity') patch[k] = cur.trim() === '' ? null : Number(cur);
      else patch[k] = cur.trim() === '' ? null : cur;
    });
    return patch;
  }
  function setSaveState(st, msg) {
    var bar = $('savebar');
    bar.setAttribute('data-state', st);
    setText('save-msg', msg);
  }
  function setDirty(d) {
    state.dirty = d;
    $('save-btn').disabled = !d;
    $('discard-btn').disabled = !d;
    if (d) setSaveState('dirty', 'Unsaved changes');
    else if ($('savebar').getAttribute('data-state') !== 'saved') setSaveState('clean', 'No unsaved changes');
  }
  function onFormInput(e) {
    if (e && e.target) clearError(e.target.name);
    if (e && e.target === field('description')) updateCount();
    if (e && (e.target === field('starts_at') || e.target === field('ends_at'))) updateWhenPreview();
    clearTimeout(saveTimer);
    setDirty(Object.keys(buildPatch()).length > 0);
  }
  function updateCount() {
    var len = field('description').value.length, c = $('desc-count');
    c.textContent = len.toLocaleString('en-IN') + ' / ' + DESC_MAX.toLocaleString('en-IN');
    c.classList.toggle('is-near', len > DESC_MAX * 0.9 && len <= DESC_MAX);
    c.classList.toggle('is-over', len > DESC_MAX);
  }
  function updateWhenPreview() {
    var s = fromIstInput(field('starts_at').value), e = fromIstInput(field('ends_at').value);
    setText('when-preview', s ? 'Guests will see: ' + whenLine({ starts_at: s, ends_at: e }) : '');
  }
  function clearError(k) {
    var el = $('err-' + k), f = field(k);
    if (el) { el.hidden = true; el.textContent = ''; }
    if (f) f.removeAttribute('aria-invalid');
  }
  function clearErrors() { ALL_FIELDS.forEach(clearError); }
  function showError(k, msg) {
    var el = $('err-' + k), f = field(k);
    if (el) { el.textContent = msg; el.hidden = false; }
    if (f) { f.setAttribute('aria-invalid', 'true'); f.setAttribute('aria-errormessage', 'err-' + k); }
  }
  function validate(patch) {
    var errs = {};
    var val = function (k) { return currentFormValue(k).trim(); };
    if (val('name').length < 2) errs.name = 'Enter the event name.';
    if (!val('venue')) errs.venue = 'Enter a venue (or “Venue to be announced”).';
    if (!val('city')) errs.city = 'Enter the city.';
    if (currentFormValue('description').length > DESC_MAX) errs.description = 'Keep it under ' + DESC_MAX + ' characters.';
    var s = fromIstInput(val('starts_at')), e = fromIstInput(val('ends_at'));
    if (!s) errs.starts_at = 'Pick a start date and time.';
    if ('ends_at' in patch && val('ends_at') && !e) errs.ends_at = 'Pick a valid end time.';
    if (s && e && new Date(s) >= new Date(e)) errs.ends_at = 'The end has to be after the start.';
    var cap = val('capacity');
    if (cap && !/^\d+$/.test(cap)) errs.capacity = 'Use a whole number, or leave blank for no limit.';
    var mu = val('map_url');
    if (mu && !/^https?:\/\/\S+$/i.test(mu)) errs.map_url = 'Paste a full link starting with https://';
    var ce = val('contact_email');
    if (ce && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(ce)) errs.contact_email = 'Enter a valid email.';
    var cp = val('contact_phone');
    if (cp && !/^\+?[0-9]{10,15}$/.test(cp.replace(/[\s\-.()]/g, ''))) errs.contact_phone = 'Use 10–15 digits, e.g. +91 98765 43210.';
    return errs;
  }
  async function onSave(ev) {
    ev.preventDefault();
    var patch = buildPatch();
    if (!Object.keys(patch).length) return;
    clearErrors();
    var errs = validate(patch), keys = Object.keys(errs);
    if (keys.length) {
      keys.forEach(function (k) { showError(k, errs[k]); });
      setSaveState('error', keys.length === 1 ? 'Check ' + LABELS[keys[0]].toLowerCase() + '.' : 'Check the ' + keys.length + ' highlighted fields.');
      field(keys[0]).focus();
      return;
    }
    var btn = $('save-btn');
    btn.disabled = true; btn.classList.add('is-busy'); $('discard-btn').disabled = true;
    setSaveState('dirty', 'Saving…');
    try {
      var r = await rpc('admin_update_event', { p_slug: SLUG, p_patch: patch });
      if (!r || !r.ok) {
        var f = r && r.field, msg = (r && r.message) || (r && r.error) || 'Couldn’t save.';
        if (f && field(f)) { showError(f, capital(msg) + '.'); field(f).focus(); }
        setSaveState('error', 'Couldn’t save: ' + (f && LABELS[f] ? LABELS[f] + ' ' : '') + msg + '.');
        btn.disabled = false; $('discard-btn').disabled = false;
        return;
      }
      state.event = r.event;
      fillForm(state.event);
      setSaveState('saved', 'Saved. Changes are live on the RSVP page.');
      renderOverview();
      saveTimer = setTimeout(function () { if (!state.dirty) setSaveState('clean', 'No unsaved changes'); }, 6000);
    } catch (e) {
      if (isForbidden(e)) { setSaveState('error', 'Your session has expired. Sign in again; your edits are still here.'); }
      else setSaveState('error', 'Couldn’t save: ' + e.message);
      btn.disabled = false; $('discard-btn').disabled = false;
    } finally {
      btn.classList.remove('is-busy');
    }
  }
  function capital(s) { s = String(s || ''); return s.charAt(0).toUpperCase() + s.slice(1); }

  // ------------------------------------------------------------------ tables
  function cmp(a, b) {
    if (a == null || a === '') return (b == null || b === '') ? 0 : 1;
    if (b == null || b === '') return -1;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    if (typeof a === 'boolean') return (a === b) ? 0 : (a ? -1 : 1);
    return String(a).localeCompare(String(b), 'en', { sensitivity: 'base', numeric: true });
  }
  function makeTable(opts) {
    // opts: {table, empty, cols:[{key,label,sortVal?,cell(row)->Node|string}], rows(), sort:{key,dir}, emptyText()}
    var t = $(opts.table), headRow = t.tHead.rows[0], body = t.tBodies[0];
    var sort = opts.sort;
    function renderHead() {
      clear(headRow);
      opts.cols.forEach(function (c) {
        var th = h('th', { scope: 'col', class: c.thClass || null });
        if (c.head) { th.append(c.head()); headRow.append(th); return; }
        if (sort.key === c.key) th.setAttribute('aria-sort', sort.dir === 'asc' ? 'ascending' : 'descending');
        th.append(h('button', { class: 'th-b', type: 'button', text: c.label, onclick: function () {
          if (sort.key === c.key) sort.dir = sort.dir === 'asc' ? 'desc' : 'asc';
          else { sort.key = c.key; sort.dir = c.defaultDir || 'asc'; }
          render();
          var b = headRow.querySelector('th[aria-sort] .th-b'); if (b) b.focus();
        } }));
        headRow.append(th);
      });
    }
    function render() {
      renderHead();
      var col = opts.cols.filter(function (c) { return c.key === sort.key; })[0];
      var get = (col && col.sortVal) || function (r) { return r[sort.key]; };
      var rows = opts.rows().slice().sort(function (a, b) {
        var d = cmp(get(a), get(b));
        return sort.dir === 'asc' ? d : -d;
      });
      clear(body);
      var frag = document.createDocumentFragment();
      rows.forEach(function (r) {
        var tr = h('tr', { 'data-id': r.id });
        opts.cols.forEach(function (c) {
          var v = c.cell ? c.cell(r) : r[c.key];
          var td = h('td', { class: c.tdClass || null, 'data-label': c.label });
          if (v instanceof Node) td.append(v); else td.textContent = v == null || v === '' ? '—' : String(v);
          tr.append(td);
        });
        frag.append(tr);
      });
      body.append(frag);
      if (opts.after) opts.after(rows);
      var e = $(opts.empty);
      e.hidden = rows.length > 0;
      e.textContent = rows.length ? '' : opts.emptyText();
      t.hidden = rows.length === 0 && !opts.rowsTotal();
    }
    return { render: render };
  }
  function stack(main, sub, cls) {
    var w = h('span', { class: cls || 'td-name' }, main || '—');
    var frag = document.createDocumentFragment();
    frag.append(w);
    if (sub) frag.append(h('span', { class: 'td-sub', text: sub }));
    return frag;
  }
  function wrapFrag(frag) { var s = h('span'); s.append(frag); return s; }
  var dietLabel = function (d) { return d === 'veg' ? 'Veg' : d === 'non_veg' ? 'Non-veg' : (d || ''); };

  // ------------------------------------------------------------------ guests
  var guestQuery = '', guestStatus = '';
  function guestRows() {
    var q = guestQuery.trim().toLowerCase();
    return state.guests.filter(function (g) {
      if (guestStatus && g.status !== guestStatus) return false;
      if (!q) return true;
      return [g.full_name, g.company, g.email, g.phone, g.designation, g.referred_by_name]
        .some(function (v) { return v && String(v).toLowerCase().indexOf(q) >= 0; });
    });
  }
  function statusSelect(g) {
    var sel = h('select', { class: 'status', 'data-v': g.status, 'aria-label': 'Status for ' + g.full_name,
      onchange: function () { changeStatus(g, sel); } });
    STATUSES.forEach(function (s) { sel.append(h('option', { value: s, text: STATUS_LABEL[s] })); });
    sel.value = g.status;
    return sel;
  }

  // ---- selection ("Approve selected")
  var selected = {};                     // id -> true
  function selectedIds() {
    var have = {};
    state.guests.forEach(function (g) { have[g.id] = true; });
    return Object.keys(selected).filter(function (id) { return have[id]; });
  }
  function rowCheckbox(g) {
    var cb = h('input', { type: 'checkbox', class: 'cb-in', 'data-id': g.id,
      onchange: function () { if (cb.checked) selected[g.id] = true; else delete selected[g.id]; updateBulk(); } });
    cb.checked = !!selected[g.id];
    return h('label', { class: 'cb' }, cb, h('span', { class: 'sr', text: 'Select ' + g.full_name }));
  }
  function headCheckbox() {
    var cb = h('input', { type: 'checkbox', class: 'cb-in', id: 'select-all', onchange: function () {
      guestRows().forEach(function (g) { if (cb.checked) selected[g.id] = true; else delete selected[g.id]; });
      guestTable.render();
      updateBulk();
      var again = $('select-all'); if (again) again.focus();
    } });
    return h('label', { class: 'cb' }, cb, h('span', { class: 'sr', text: 'Select all shown guests' }));
  }
  function updateBulk() {
    var ids = selectedIds(), shown = guestRows();
    var pendingSel = ids.filter(function (id) { return guestById(id) && guestById(id).status !== 'confirmed'; }).length;
    setText('bulk-count', ids.length ? ids.length + ' selected' : 'None selected');
    var btn = $('approve-btn');
    btn.disabled = pendingSel === 0;
    btn.textContent = pendingSel ? 'Approve selected (' + pendingSel + ')' : 'Approve selected';
    var all = $('select-all');
    if (all) {
      var on = shown.filter(function (g) { return selected[g.id]; }).length;
      all.checked = shown.length > 0 && on === shown.length;
      all.indeterminate = on > 0 && on < shown.length;
    }
  }
  function guestById(id) { return state.guests.filter(function (g) { return g.id === id; })[0]; }

  function lastEmailCell(g) {
    var m = g.last_email;
    if (!m) return '—';
    var label = EMAIL_LABEL[m.template] || m.template, st = EMAIL_STATE[m.status] || m.status;
    var w = h('span', { class: 'td-plain' + (m.status === 'failed' ? ' is-failed' : '') }, label);
    var frag = document.createDocumentFragment();
    frag.append(w, h('span', { class: 'td-sub' + (m.status === 'failed' ? ' is-failed' : ''),
      text: st + (m.at && m.status === 'sent' ? ' · ' + fmtShort(m.at) : '') }));
    return wrapFrag(frag);
  }

  var guestTable = makeTable({
    table: 'guest-table', empty: 'guest-empty', sort: { key: 'created_at', dir: 'desc' },
    rows: guestRows, rowsTotal: function () { return state.guests.length; },
    after: function () { updateBulk(); },
    emptyText: function () {
      return state.guests.length ? 'No guests match your search.' : 'No RSVPs yet. They’ll appear here as people register.';
    },
    cols: [
      { key: '_sel', label: 'Select', head: headCheckbox, thClass: 'th-select', tdClass: 'td-select', cell: rowCheckbox },
      { key: 'full_name', label: 'Name', cell: function (g) { return wrapFrag(stack(g.full_name, g.designation)); } },
      { key: 'company', label: 'Company' },
      { key: 'email', label: 'Email · Phone', cell: function (g) { return wrapFrag(stack(g.email, g.phone, 'td-plain')); } },
      { key: 'diet', label: 'Diet', cell: function (g) { return dietLabel(g.diet); } },
      { key: 'alcohol', label: 'Alcohol', cell: function (g) { return g.alcohol ? 'Yes' : 'No'; } },
      { key: 'status', label: 'Status', sortVal: function (g) { return STATUSES.indexOf(g.status); }, cell: statusSelect },
      { key: 'last_email', label: 'Last email', sortVal: function (g) { return g.last_email ? g.last_email.template : null; }, cell: lastEmailCell },
      { key: 'source', label: 'Source · Referred by', sortVal: function (g) { return (g.source || '') + ' ' + (g.referred_by_name || ''); },
        cell: function (g) { return wrapFrag(stack(g.source === 'referral' ? 'Referral' : 'Direct', g.referred_by_name ? 'by ' + g.referred_by_name : null, 'td-plain')); } },
      { key: 'created_at', label: 'Registered (IST)', defaultDir: 'desc', tdClass: 'td-muted',
        sortVal: function (g) { return g.created_at ? Date.parse(g.created_at) : null; },
        cell: function (g) { return fmtShort(g.created_at); } }
    ]
  });
  function renderGuests() {
    var total = state.guests.length, shown = guestRows().length;
    var pend = state.guests.filter(function (g) { return g.status === 'registered'; }).length;
    setText('guests-sub', total === 0 ? 'No RSVPs yet.'
      : (shown === total ? total + (total === 1 ? ' guest' : ' guests') : shown + ' of ' + total + ' guests') +
        (pend ? ' · ' + pend + ' pending approval' : ''));
    guestTable.render();
  }
  var toastTimer = null;
  function toast(msg, isError) {
    var t = $('guest-toast');
    t.textContent = msg; t.hidden = false;
    t.classList.toggle('is-error', !!isError);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, isError ? 8000 : 4500);
  }
  // Re-render the table and put focus back on the control the admin was using.
  function rerenderGuestsKeepFocus(id, selector) {
    renderGuests();
    var el = id && document.querySelector('#guest-table tr[data-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"] ' + selector);
    (el || $('guest-search')).focus();
  }

  // ------------------------------------------------------------------ confirm dialog
  // confirmDialog({title, desc, notify: bool|null, okLabel}) -> Promise<{ok, notify}>
  // notify null hides the "Send email" checkbox (nothing would be sent anyway).
  var dlgState = null;
  function confirmDialog(o) {
    var dlg = $('status-dlg');
    if (dlgState) dlgState.finish(false);
    setText('dlg-title', o.title);
    setText('dlg-desc', o.desc);
    setText('dlg-ok', o.okLabel || 'Confirm');
    var cb = $('dlg-notify');
    $('dlg-notify-row').hidden = o.notify === null;
    cb.checked = o.notify !== false;
    updateNotifyHint();
    var opener = document.activeElement;
    return new Promise(function (resolve) {
      dlgState = {
        finish: function (ok) {
          if (!dlgState) return;
          var notify = $('dlg-notify-row').hidden ? false : cb.checked;
          dlgState = null;
          if (dlg.open) dlg.close();
          document.body.classList.remove('has-dlg');
          resolve({ ok: ok, notify: notify, opener: opener });
        }
      };
      document.body.classList.add('has-dlg');
      if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
      $('dlg-ok').focus();
    });
  }
  function updateNotifyHint() {
    setText('dlg-notify-hint', $('dlg-notify').checked ? 'The email goes out within a minute.'
      : 'No email. The status changes quietly.');
  }
  function dlgFocusables() {
    return Array.prototype.filter.call($('status-dlg').querySelectorAll('button, input, [tabindex]:not([tabindex="-1"])'),
      function (el) { return !el.disabled && el.offsetParent !== null; });
  }
  function initDialog() {
    var dlg = $('status-dlg');
    $('dlg-form').addEventListener('submit', function (e) { e.preventDefault(); if (dlgState) dlgState.finish(true); });
    $('dlg-cancel').addEventListener('click', function () { if (dlgState) dlgState.finish(false); });
    $('dlg-notify').addEventListener('change', updateNotifyHint);
    // Esc: the native "cancel" event; handled here so the promise always settles.
    dlg.addEventListener('cancel', function (e) { e.preventDefault(); if (dlgState) dlgState.finish(false); });
    dlg.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); if (dlgState) dlgState.finish(false); return; }
      if (e.key !== 'Tab') return;
      var f = dlgFocusables(); if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (e.shiftKey && (document.activeElement === first || !dlg.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !dlg.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
    });
    // A click on the backdrop (outside the panel) cancels.
    dlg.addEventListener('click', function (e) { if (e.target === dlg && dlgState) dlgState.finish(false); });
  }

  // ------------------------------------------------------------------ status changes
  function emailNote(r) {
    return r && r.email_queued ? ' Email queued.' : (r && r.changed === false ? '' : ' No email sent.');
  }
  async function changeStatus(g, sel) {
    var prev = g.status, next = sel.value;
    if (prev === next) return;
    var willEmail = !!STATUS_EMAIL[next];
    var res = await confirmDialog({
      title: 'Mark ' + g.full_name + ' as ' + STATUS_LABEL[next] + '?',
      desc: willEmail ? STATUS_EMAIL[next] : 'Moving a guest back to pending doesn’t send an email.',
      notify: willEmail ? true : null,
      okLabel: 'Mark as ' + STATUS_LABEL[next]
    });
    if (!res.ok) {                                                              // cancelled: put it back
      sel.value = prev; sel.setAttribute('data-v', prev);
      sel.focus();
      return;
    }
    g.status = next; sel.setAttribute('data-v', next); sel.disabled = true;      // optimistic
    var ok = false;
    try {
      var r = await rpc('admin_set_registration_status', { p_id: g.id, p_status: next, p_notify: !!res.notify });
      if (!r || !r.ok) throw new ApiError(400, (r && r.error) === 'not_found' ? 'This guest no longer exists.' : 'The status was rejected.');
      if (r.updated_at) g.updated_at = r.updated_at;
      if (r.email_queued) g.last_email = { template: STATUS_TEMPLATE[next], status: 'pending', at: null };
      ok = true;
      toast(g.full_name + ' is now ' + STATUS_LABEL[next].toLowerCase() + '.' + emailNote(r));
      refreshStats();
    } catch (e) {
      g.status = prev; sel.value = prev; sel.setAttribute('data-v', prev);         // rollback
      toast('Couldn’t update ' + g.full_name + ': ' + e.message, true);
    } finally {
      sel.disabled = false;
      rerenderGuestsKeepFocus(g.id, 'select.status');
    }
    return ok;
  }
  var STATUS_TEMPLATE = { confirmed: 'approved', waitlisted: 'waitlisted', declined: 'declined' };

  async function approveSelected() {
    var ids = selectedIds().filter(function (id) { var g = guestById(id); return g && g.status !== 'confirmed'; });
    if (!ids.length) return;
    var one = ids.length === 1 ? guestById(ids[0]) : null;
    var res = await confirmDialog({
      title: one ? 'Approve ' + one.full_name + '?' : 'Approve ' + ids.length + ' guests?',
      desc: one ? STATUS_EMAIL.confirmed : 'We’ll email each of them their seat confirmation with a calendar invite.',
      notify: true,
      okLabel: one ? 'Approve' : 'Approve ' + ids.length
    });
    var btn = $('approve-btn');
    if (!res.ok) { btn.focus(); return; }
    btn.disabled = true; btn.classList.add('is-busy');
    try {
      var r = await rpc('admin_bulk_set_status', { p_ids: ids, p_status: 'confirmed', p_notify: !!res.notify });
      if (!r || !r.ok) throw new ApiError(400, 'The request was rejected.');
      (r.results || []).forEach(function (x) {
        var g = guestById(x.id);
        if (!g || !x.ok) return;
        g.status = 'confirmed';
        if (x.email_queued) g.last_email = { template: 'approved', status: 'pending', at: null };
        delete selected[x.id];
      });
      var nApproved = (r.updated || 0);
      toast(nApproved + (nApproved === 1 ? ' guest' : ' guests') + ' approved.' +
        (r.emails_queued ? ' ' + r.emails_queued + (r.emails_queued === 1 ? ' email' : ' emails') + ' queued.' : ' No emails sent.') +
        (r.not_found ? ' ' + r.not_found + ' no longer exist.' : ''));
      refreshStats();
    } catch (e) {
      toast('Couldn’t approve the selected guests: ' + e.message, true);
    } finally {
      btn.classList.remove('is-busy');
      renderGuests();
      btn.focus();
      if (btn.disabled) $('guest-search').focus();
    }
  }

  // CSV (client-side). Every cell is quoted; cells that a spreadsheet would treat as a
  // formula are prefixed with an apostrophe (phone numbers like +91… are left alone).
  function csvCell(v) {
    var s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^\+?\d[\d\s]*$/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  }
  function guestsCsv() {
    var head = ['Name', 'Designation', 'Company', 'Email', 'Phone', 'Diet', 'Alcohol', 'Status', 'Source',
                'Referred by', 'Referred by email', 'Invited friend', 'Registered (IST)', 'Registration ID'];
    var rows = state.guests.slice().sort(function (a, b) { return cmp(Date.parse(a.created_at), Date.parse(b.created_at)); })
      .map(function (g) {
        return [g.full_name, g.designation, g.company, g.email, g.phone, dietLabel(g.diet), g.alcohol ? 'Yes' : 'No',
                STATUS_LABEL[g.status] || g.status, g.source === 'referral' ? 'Referral' : 'Direct',
                g.referred_by_name, g.referred_by_email, g.friend_name, istStamp(g.created_at), g.id];
      });
    return [head].concat(rows).map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n';
  }
  function exportCsv() {
    var blob = new Blob(['﻿' + guestsCsv()], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = h('a', { href: url, download: 'cfo-dinner-guests-' + istStamp(new Date().toISOString()).slice(0, 10) + '.csv' });
    a.hidden = true;
    document.body.append(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 1000);
  }

  // ------------------------------------------------------------------ referrals
  var REF_STATUS = {
    registered: ['Joined', 'chip chip-solid'], opened: ['Opened', 'chip chip-outline'], sent: ['Sent', 'chip'],
    queued: ['Queued', 'chip chip-muted'], failed: ['Failed', 'chip chip-outline'], duplicate: ['Duplicate', 'chip chip-muted']
  };
  var refQuery = '';
  function refRows() {
    var q = refQuery.trim().toLowerCase();
    if (!q) return state.refs;
    return state.refs.filter(function (r) {
      return [r.name, r.email, r.phone, r.referrer_name, r.referrer_email, r.referrer_company]
        .some(function (v) { return v && String(v).toLowerCase().indexOf(q) >= 0; });
    });
  }
  var refTable = makeTable({
    table: 'ref-table', empty: 'ref-empty', sort: { key: 'created_at', dir: 'desc' },
    rows: refRows, rowsTotal: function () { return state.refs.length; },
    emptyText: function () { return state.refs.length ? 'No referrals match your search.' : 'No referrals yet.'; },
    cols: [
      { key: 'name', label: 'Invited guest', cell: function (r) { return wrapFrag(stack(r.name, r.email)); } },
      { key: 'phone', label: 'Phone', tdClass: 'td-muted' },
      { key: 'referrer_name', label: 'Referred by', cell: function (r) { return wrapFrag(stack(r.referrer_name, r.referrer_company)); } },
      { key: 'status', label: 'Status', cell: function (r) {
          var s = REF_STATUS[r.status] || [r.status, 'chip'];
          var label = s[0];
          if (r.status === 'duplicate' && r.dup_reason) label += r.dup_reason === 'already_registered' ? ' · already registered' : ' · already invited';
          return h('span', { class: s[1], text: label });
        } },
      { key: 'sent_at', label: 'Sent (IST)', tdClass: 'td-muted', defaultDir: 'desc',
        sortVal: function (r) { return r.sent_at ? Date.parse(r.sent_at) : null; }, cell: function (r) { return fmtShort(r.sent_at); } },
      { key: 'opened_at', label: 'Opened (IST)', tdClass: 'td-muted', defaultDir: 'desc',
        sortVal: function (r) { return r.opened_at ? Date.parse(r.opened_at) : null; }, cell: function (r) { return fmtShort(r.opened_at); } },
      { key: 'created_at', label: 'Referred (IST)', tdClass: 'td-muted', defaultDir: 'desc',
        sortVal: function (r) { return r.created_at ? Date.parse(r.created_at) : null; }, cell: function (r) { return fmtShort(r.created_at); } }
    ]
  });
  function renderRefs() {
    var total = state.refs.length, joined = state.refs.filter(function (r) { return r.status === 'registered'; }).length;
    setText('refs-sub', total ? total + (total === 1 ? ' referral' : ' referrals') + ' · ' + joined + ' joined' : 'Guests can refer one fellow finance leader each.');
    refTable.render();
  }

  // ------------------------------------------------------------------ demo data (in memory)
  var Demo = (function () {
    var BASE = Date.parse('2026-11-27T18:00:00+05:30');
    var people = [
      ['Ananya Krishnan', 'CFO', 'Northwind Logistics', 'veg', false, 'confirmed'],
      ['Rohan Mehta', 'VP Finance', 'Kestrel Health', 'non_veg', true, 'confirmed'],
      ['Priya Raghavan', 'Head of Finance', 'Lumen Retail', 'veg', true, 'registered'],
      ['Vikram Shetty', 'CFO', 'Arcadia Software', 'non_veg', true, 'confirmed'],
      ['Meera Iyer', 'Finance Controller', 'Lotus Capital', 'veg', false, 'registered'],
      ['Karthik Rao', 'CFO', 'Bluepeak Foods', 'non_veg', false, 'waitlisted'],
      ['Sneha Kulkarni', 'Director, FP&A', 'Tidewater Energy', 'veg', true, 'registered'],
      ['Arjun Nair', 'CFO', 'Quartz Mobility', 'non_veg', true, 'declined'],
      ['Divya Menon', 'VP Finance', 'Saffron Hotels', 'veg', false, 'confirmed'],
      ['Rahul Desai', 'Group CFO', 'Monsoon Media', 'non_veg', true, 'registered'],
      ['Kavya Reddy', 'Head of Treasury', 'Granite Infra', 'veg', false, 'registered'],
      ['Aditya Bhat', 'CFO', 'Copperleaf Pharma', 'non_veg', true, 'confirmed'],
      ['Nisha Pillai', 'Finance Director', 'Orbit Telecom', 'veg', true, 'registered'],
      ['Sanjay Gupta', 'CFO', 'Harbor Fintech', 'non_veg', false, 'confirmed'],
      ['Lakshmi Sundar', 'VP Finance', 'Evergreen Edu', 'veg', false, 'waitlisted'],
      ['Imran Shaikh', 'CFO', 'Falcon Aero', 'non_veg', true, 'registered'],
      ['Pooja Hegde', 'Controller', 'Indigo Textiles', 'veg', false, 'registered'],
      ['Nikhil Jain', 'CFO', 'Summit Realty', 'non_veg', true, 'confirmed']
    ];
    var guests = people.map(function (p, i) {
      var first = p[0].split(' ')[0].toLowerCase(), dom = p[2].split(' ')[0].toLowerCase();
      var created = new Date(BASE - (people.length - i) * 7.3 * 3600e3).toISOString();
      return { id: 'demo-' + (1000 + i), full_name: p[0], designation: p[1], company: p[2],
        email: first + '@' + dom + '.example.com', phone: '+9198' + String(45000000 + i * 137911).slice(0, 8),
        diet: p[3], alcohol: p[4], status: p[5], source: 'direct', referred_by: null, referred_by_name: null,
        referred_by_email: null, friend_name: null, friend_email: null, friend_status: null,
        reminder_sent_at: null,
        last_email: { template: p[5] === 'registered' ? 'confirmation' : ({ confirmed: 'approved', waitlisted: 'waitlisted', declined: 'declined' })[p[5]],
                      status: 'sent', at: new Date(Date.parse(created) + (p[5] === 'registered' ? 60e3 : 30 * 3600e3)).toISOString() },
        created_at: created, updated_at: created };
    });
    function link(refIdx, newIdx) {
      var a = guests[refIdx], b = guests[newIdx];
      b.source = 'referral'; b.referred_by = a.id; b.referred_by_name = a.full_name; b.referred_by_email = a.email;
      a.friend_name = b.full_name; a.friend_email = b.email; a.friend_status = 'registered';
    }
    link(0, 6); link(3, 11); link(1, 15);
    var refs = [
      [0, 'Sneha Kulkarni', 'registered', 6], [3, 'Aditya Bhat', 'registered', 11], [1, 'Imran Shaikh', 'registered', 15],
      [2, 'Farah Siddiqui', 'opened'], [4, 'Gaurav Malhotra', 'sent'], [8, 'Tara Fernandes', 'opened'],
      [9, 'Varun Chawla', 'sent'], [12, 'Ishaan Kapoor', 'queued'], [13, 'Ritu Saxena', 'duplicate']
    ].map(function (r, i) {
      var g = guests[r[0]], created = new Date(Date.parse(g.created_at) + 60e3).toISOString();
      var sent = r[2] !== 'queued' ? new Date(Date.parse(created) + 120e3).toISOString() : null;
      var opened = (r[2] === 'opened' || r[2] === 'registered') ? new Date(Date.parse(created) + 5 * 3600e3).toISOString() : null;
      var first = r[1].split(' ')[0].toLowerCase();
      return { id: 'demo-ref-' + i, name: r[1], email: r[3] != null ? guests[r[3]].email : first + '@example.com',
        phone: i % 3 ? '+9199' + String(10000000 + i * 4111111).slice(0, 8) : null, status: r[2],
        dup_reason: r[2] === 'duplicate' ? 'already_invited' : null, referrer_id: g.id, referrer_name: g.full_name,
        referrer_email: g.email, referrer_company: g.company,
        converted_registration_id: r[3] != null ? guests[r[3]].id : null,
        sent_at: r[2] === 'duplicate' ? null : sent, opened_at: opened, created_at: created };
    });
    guests[2].friend_name = 'Farah Siddiqui'; guests[2].friend_status = 'opened';
    var event = { id: 'demo-event', slug: SLUG, name: 'The CFO Dinner',
      tagline: 'An evening with the finance leaders of Bengaluru.',
      description: 'A small, unhurried dinner for CFOs and finance heads in Bengaluru. No panels and no pitches: just good food, a quiet room and the kind of conversations that are hard to have at a conference.\n\nWe keep the guest list short on purpose. Come meet peers who deal with the same closes, audits and board decks as you do, compare notes on what is working, and leave with a few new numbers in your phone.',
      starts_at: '2026-12-11T19:30:00+05:30', ends_at: '2026-12-11T22:30:00+05:30', venue: 'Venue to be announced',
      venue_address: null, city: 'Whitefield, Bengaluru', map_url: null, dress_code: 'Smart casual', capacity: 40,
      is_open: true, contact_email: 'maneeshwar.r@volopay.co', contact_phone: null,
      created_at: '2026-11-20T10:00:00+05:30', updated_at: '2026-11-27T16:12:00+05:30' };

    function stats() {
      var c = function (f) { return guests.filter(f).length; };
      var live = function (g) { return g.status !== 'declined'; };
      var rc = function (s) { return refs.filter(function (r) { return r.status === s; }).length; };
      return { slug: SLUG, capacity: event.capacity, is_open: event.is_open,
        seats_taken: c(function (g) { return g.status === 'registered' || g.status === 'confirmed'; }),
        pending_approval: c(function (g) { return g.status === 'registered'; }),
        reminders: { queued: 0, sent: 0, pending: 0, failed: 0 },
        registrations: { total: guests.length, registered: c(function (g) { return g.status === 'registered'; }),
          pending: c(function (g) { return g.status === 'registered'; }),
          confirmed: c(function (g) { return g.status === 'confirmed'; }), waitlisted: c(function (g) { return g.status === 'waitlisted'; }),
          declined: c(function (g) { return g.status === 'declined'; }) },
        diet: { veg: c(function (g) { return live(g) && g.diet === 'veg'; }), non_veg: c(function (g) { return live(g) && g.diet === 'non_veg'; }) },
        alcohol: { yes: c(function (g) { return live(g) && g.alcohol; }), no: c(function (g) { return live(g) && !g.alcohol; }) },
        referrals: { total: refs.length, queued: rc('queued'), sent: rc('sent'), opened: rc('opened'),
          registered: rc('registered'), duplicate: rc('duplicate'), failed: rc('failed') },
        outbox: { pending: 2, sending: 0, sent: 31, failed: 0 } };
    }
    // Mirrors private.set_status (004_flow.sql): email only when the status changes and notify is on.
    function demoSetStatus(id, status, notify) {
      var g = guests.filter(function (x) { return x.id === id; })[0];
      if (!g) return { ok: false, error: 'not_found' };
      var prev = g.status;
      if (prev === status) return { ok: true, id: g.id, status: status, previous_status: prev, changed: false, email_queued: false, updated_at: g.updated_at };
      g.status = status; g.updated_at = new Date().toISOString();
      var tpl = ({ confirmed: 'approved', waitlisted: 'waitlisted', declined: 'declined' })[status];
      var queued = !!(notify && tpl);
      if (queued) g.last_email = { template: tpl, status: 'pending', at: null };
      return { ok: true, id: g.id, status: status, previous_status: prev, changed: true, email_queued: queued, updated_at: g.updated_at };
    }
    var clone = function (x) { return JSON.parse(JSON.stringify(x)); };
    var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
    async function rpc(fn, a) {
      await wait(120);
      switch (fn) {
        case 'admin_me': return { email: 'maneeshwar.r@volopay.co', is_admin: true };
        case 'admin_get_event': return clone(event);
        case 'admin_stats': return stats();
        case 'admin_list_registrations': return clone(guests);
        case 'admin_list_referrals': return clone(refs);
        case 'admin_set_registration_status': {
          if (STATUSES.indexOf(a.p_status) < 0) return { ok: false, error: 'invalid_input', field: 'status' };
          return demoSetStatus(a.p_id, a.p_status, a.p_notify !== false);
        }
        case 'admin_bulk_set_status': {
          if (STATUSES.indexOf(a.p_status) < 0) return { ok: false, error: 'invalid_input', field: 'status' };
          var out = { ok: true, status: a.p_status, requested: 0, updated: 0, unchanged: 0, not_found: 0, emails_queued: 0, results: [] };
          (a.p_ids || []).filter(function (id, i, arr) { return arr.indexOf(id) === i; }).forEach(function (id) {
            var r = demoSetStatus(id, a.p_status, a.p_notify !== false);
            out.requested++;
            if (!r.ok) { out.not_found++; out.results.push({ id: id, ok: false, error: r.error }); return; }
            if (r.changed) out.updated++; else out.unchanged++;
            if (r.email_queued) out.emails_queued++;
            out.results.push({ id: id, ok: true, changed: r.changed, email_queued: r.email_queued });
          });
          return out;
        }
        case 'admin_update_event': {
          var p = a.p_patch || {}, next = clone(event);
          var ok = Object.keys(p).every(function (k) { return ALL_FIELDS.indexOf(k) >= 0; });
          if (!ok) return { ok: false, error: 'invalid_input', field: Object.keys(p).filter(function (k) { return ALL_FIELDS.indexOf(k) < 0; })[0], message: 'unknown field' };
          Object.keys(p).forEach(function (k) { next[k] = typeof p[k] === 'string' ? p[k].trim() : p[k]; });
          if (next.description && next.description.length > DESC_MAX) return { ok: false, error: 'invalid_input', field: 'description', message: 'too long (max 4000 characters)' };
          if (next.ends_at && Date.parse(next.starts_at) >= Date.parse(next.ends_at)) return { ok: false, error: 'invalid_input', field: 'ends_at', message: 'must be after the start time' };
          next.updated_at = new Date().toISOString();
          event = next;
          return { ok: true, event: clone(event) };
        }
      }
      throw new ApiError(404, 'Unknown function ' + fn);
    }
    return { rpc: rpc };
  })();

  // ------------------------------------------------------------------ wire up
  function init() {
    $('signin-form').addEventListener('submit', onSignin);
    $('signin-email').addEventListener('input', function () { $('signin-err').hidden = true; $('signin-email').removeAttribute('aria-invalid'); });
    $('sent-back').addEventListener('click', function () { showSignin(); $('signin-email').focus(); });
    $('sign-out').addEventListener('click', signOut);
    $('denied-signout').addEventListener('click', signOut);
    $('fatal-retry').addEventListener('click', function () { location.reload(); });
    TABS.forEach(function (t) {
      $('tab-' + t).addEventListener('click', function () { selectTab(t, false); });
      $('tab-' + t).addEventListener('keydown', onTabKey);
    });
    var form = $('event-form');
    form.addEventListener('input', onFormInput);
    form.addEventListener('change', onFormInput);
    form.addEventListener('submit', onSave);
    $('discard-btn').addEventListener('click', function () { fillForm(state.event); field('name').focus(); });
    $('guest-search').addEventListener('input', function (e) { guestQuery = e.target.value; renderGuests(); });
    $('ref-search').addEventListener('input', function (e) { refQuery = e.target.value; renderRefs(); });
    Array.prototype.forEach.call($('guest-filter').querySelectorAll('.seg-b'), function (b) {
      b.addEventListener('click', function () {
        guestStatus = b.getAttribute('data-status');
        Array.prototype.forEach.call($('guest-filter').querySelectorAll('.seg-b'), function (x) {
          x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
        });
        renderGuests();
      });
    });
    $('export-btn').addEventListener('click', exportCsv);
    $('approve-btn').addEventListener('click', approveSelected);
    initDialog();
    window.addEventListener('hashchange', function () {
      var t = location.hash.replace('#', '');
      if (!$('screen-dash').hidden && TABS.indexOf(t) >= 0 && $('tab-' + t).getAttribute('aria-selected') !== 'true') selectTab(t, false);
    });
    window.addEventListener('beforeunload', function (e) {
      if (state.dirty) { e.preventDefault(); e.returnValue = ''; }
    });
    boot().catch(function (e) { fatal((e && e.message) || String(e)); });
  }

  // Exposed for tests only (pure helpers, no data).
  window.__adminHelpers = { toIstInput: toIstInput, fromIstInput: fromIstInput, csvCell: csvCell };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
