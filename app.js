/* The CFO Dinner · Volopay: RSVP + referral front-end.
   Vanilla ES2018, no dependencies. All user-provided text goes through textContent. */
(function () {
  'use strict';

  var CFG = window.APP_CONFIG || {};
  var EVENT_SLUG = CFG.EVENT_SLUG || 'cfo-dinner-blr-2026';
  var DEMO = !CFG.SUPABASE_URL || !CFG.SUPABASE_ANON_KEY ||
    CFG.SUPABASE_URL.indexOf('__') !== -1 || CFG.SUPABASE_ANON_KEY.indexOf('__') !== -1;
  var TIMEOUT_MS = 15000;
  var TZ = 'Asia/Kolkata';

  var EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
  var PHONE_STRIP_RE = /[\s\-.()]/g;
  var PHONE_RE = /^\+?\d{10,15}$/;

  var MSG = {
    full_name: 'Please enter your full name (at least 2 characters).',
    full_name_long: 'Name is too long (max 120 characters).',
    email: 'Please enter a valid work email address.',
    phone: 'Please enter a valid phone number, e.g. +91 98765 43210.',
    company: 'Please enter your company name (at least 2 characters).',
    company_long: 'Company name is too long (max 150 characters).',
    designation: 'Designation is too long (max 120 characters).',
    diet: 'Please choose a food preference.',
    alcohol: 'Please let us know about beverages.',
    consent: 'Please accept to continue.',
    friend_name: 'Please enter their full name (at least 2 characters).',
    friend_name_long: 'Name is too long (max 120 characters).',
    friend_email: 'Please enter a valid email address for them.',
    friend_phone: 'Please enter a valid phone number or leave it blank.'
  };

  var $ = function (id) { return document.getElementById(id); };

  var form = $('rsvp-form');
  if (!form) return;

  var els = {
    card: $('card'),
    refBadge: $('ref-badge'),
    formTitle: $('form-title'),
    demoAlert: $('demo-alert'),
    eventAlert: $('event-alert'),
    formAlert: $('form-alert'),
    submitBtn: $('submit-btn'),
    friendToggle: $('friend-toggle'),
    friendToggleText: $('friend-toggle-text'),
    friendFields: $('friend-fields'),
    friendHint: $('friend-hint'),
    success: $('success'),
    successTitle: $('success-title'),
    successLede: $('success-lede'),
    successReferral: $('success-referral'),
    successNote: $('success-note'),
    summary: $('summary'),
    editBtn: $('edit-btn'),
    metaDate: $('meta-date'),
    metaTime: $('meta-time'),
    metaVenue: $('meta-venue'),
    metaCity: $('meta-city'),
    metaMap: $('meta-map'),
    metaDress: $('meta-dress'),
    title: $('event-title'),
    tagline: $('event-tagline'),
    heroMeta: $('hero-meta'),
    description: $('event-description'),
    footerContact: $('footer-contact')
  };

  var state = {
    refToken: null,
    submitting: false,
    eventClosed: false,
    waitlist: false
  };

  /* ---------------------------------------------------------------- helpers */

  function trim(v) { return (v == null ? '' : String(v)).trim(); }

  function normalizePhone(raw) {
    var s = trim(raw).replace(PHONE_STRIP_RE, '');
    if (!PHONE_RE.test(s)) return null;
    var hasPlus = s.charAt(0) === '+';
    var digits = hasPlus ? s.slice(1) : s;
    if (!hasPlus && digits.length === 10) return '+91' + digits;
    return '+' + digits;
  }

  function normalizeEmail(raw) { return trim(raw).toLowerCase(); }

  function isEmail(v) { return v.length > 0 && v.length <= 254 && EMAIL_RE.test(v); }

  function show(el) { if (el) el.hidden = false; }
  function hide(el) { if (el) el.hidden = true; }

  function setAlert(el, text) {
    if (!el) return;
    el.textContent = text || '';
    el.hidden = !text;
  }

  function reducedMotion() {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
  }

  function scrollTo(el, block) {
    if (!el || !el.scrollIntoView) return;
    try { el.scrollIntoView({ block: block || 'center', behavior: reducedMotion() ? 'auto' : 'smooth' }); } catch (e) { el.scrollIntoView(); }
  }

  function focusNoScroll(el) {
    if (!el) return;
    try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
  }

  function firstName(full) {
    var t = trim(full).split(/\s+/)[0];
    return t || 'there';
  }

  /* ------------------------------------------------------------------- RPC */

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function rpcOnce(fn, body) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS) : null;
    var url = CFG.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/' + fn;
    return fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'apikey': CFG.SUPABASE_ANON_KEY,
        'Authorization': 'Bearer ' + CFG.SUPABASE_ANON_KEY
      },
      body: JSON.stringify(body),
      signal: ctrl ? ctrl.signal : undefined,
      cache: 'no-store',
      credentials: 'omit'
    }).then(function (res) {
      if (timer) clearTimeout(timer);
      if (res.status >= 500) {
        var e = new Error('server_' + res.status);
        e.retryable = true;
        throw e;
      }
      if (!res.ok) {
        var e2 = new Error('http_' + res.status);
        e2.retryable = false;
        throw e2;
      }
      return res.text().then(function (txt) {
        if (!txt) return null;
        try { return JSON.parse(txt); } catch (err) {
          var e3 = new Error('bad_json');
          e3.retryable = false;
          throw e3;
        }
      });
    }, function (err) {
      if (timer) clearTimeout(timer);
      var e = new Error(err && err.name === 'AbortError' ? 'timeout' : 'network');
      e.retryable = true;
      throw e;
    });
  }

  // Retries exactly once on a network error, timeout or 5xx (register upserts, so this is safe).
  function rpc(fn, body) {
    return rpcOnce(fn, body).catch(function (err) {
      if (!err || !err.retryable) throw err;
      return sleep(600).then(function () { return rpcOnce(fn, body); });
    });
  }

  /* ----------------------------------------------------------- event meta */

  function formatDate(d) {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: TZ
      }).format(d).replace(/^(\w+) /, '$1, ');
    } catch (e) { return null; }
  }

  function formatClock(d) {
    try {
      return new Intl.DateTimeFormat('en-US', {
        hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TZ
      }).format(d);
    } catch (e) { return null; }
  }

  function parseDate(iso) {
    if (!iso) return null;
    var d = new Date(iso);
    return isNaN(d.getTime()) ? null : d;
  }

  function safeHttpUrl(u) {
    u = trim(u);
    return /^https?:\/\/[^\s"'<>]+$/i.test(u) ? u : '';
  }

  // "ITPL Road, Whitefield" + "Whitefield, Bengaluru" -> "ITPL Road, Whitefield, Bengaluru" (no repeated parts).
  function joinPlace(first, rest) {
    var out = trim(first);
    String(rest || '').split(',').forEach(function (part) {
      part = trim(part);
      if (part && out.toLowerCase().indexOf(part.toLowerCase()) === -1) out = out ? out + ', ' + part : part;
    });
    return out;
  }

  function isTba(venue) { return /announced|\btba\b|\btbc\b/i.test(venue || ''); }

  // Blank-line separated plain text -> <p> elements (textContent only; single newlines kept via CSS pre-line).
  function renderParagraphs(container, text) {
    var parts = String(text).replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/)
      .map(function (s) { return s.replace(/^\s+|\s+$/g, ''); })
      .filter(function (s) { return s; });
    if (!parts.length) return;
    container.textContent = '';
    parts.forEach(function (s) {
      var p = document.createElement('p');
      p.textContent = s;
      container.appendChild(p);
    });
  }

  function renderContact(email, phone) {
    var el = els.footerContact;
    if (!el) return;
    email = trim(email);
    phone = trim(phone);
    var okEmail = email && EMAIL_RE.test(email);
    var okPhone = phone && /^[+\d][\d\s\-().]{5,24}$/.test(phone);
    if (!okEmail && !okPhone) return;
    el.textContent = '';
    el.appendChild(document.createTextNode('Questions? '));
    if (okEmail) {
      var a = document.createElement('a');
      a.href = 'mailto:' + email;
      a.textContent = email;
      el.appendChild(a);
    }
    if (okEmail && okPhone) el.appendChild(document.createTextNode(' · '));
    if (okPhone) {
      var t = document.createElement('a');
      t.href = 'tel:' + phone.replace(/[^\d+]/g, '');
      t.textContent = phone;
      el.appendChild(t);
    }
    show(el);
  }

  function renderEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    var start = parseDate(ev.starts_at);
    var end = parseDate(ev.ends_at);
    var ds = start && formatDate(start);
    var ts = start && formatClock(start);
    var te = end && start && end > start ? formatClock(end) : null;
    if (ds) els.metaDate.textContent = ds;
    if (ts) els.metaTime.textContent = te ? ts + ' – ' + te : ts + ' onwards';

    var name = trim(ev.name);
    if (name && els.title) els.title.textContent = name;
    if (trim(ev.tagline) && els.tagline) els.tagline.textContent = trim(ev.tagline);
    if (trim(ev.description) && els.description) renderParagraphs(els.description, ev.description);

    var venue = trim(ev.venue);
    var city = trim(ev.city);
    var address = trim(ev.venue_address);
    if (venue) els.metaVenue.textContent = venue;
    if (address || city) els.metaCity.textContent = joinPlace(address, city);

    if (els.metaMap) {
      var map = safeHttpUrl(ev.map_url);
      if (!map && venue && !isTba(venue)) {
        map = 'https://www.google.com/maps/search/?api=1&query=' +
          encodeURIComponent([venue, address, city].filter(Boolean).join(', '));
      }
      if (map) { els.metaMap.href = map; show(els.metaMap); } else { hide(els.metaMap); }
    }

    if (trim(ev.dress_code) && els.metaDress) els.metaDress.textContent = trim(ev.dress_code);

    if (els.heroMeta && (ds || venue || city)) {
      var place = venue && !isTba(venue) ? joinPlace(venue, city) : city;
      var when = [ds, ts].filter(Boolean).join(' · ');
      els.heroMeta.textContent = '';
      var a = document.createElement('span');
      a.textContent = when;
      els.heroMeta.appendChild(a);
      if (when && place) {
        var sep = document.createElement('span');
        sep.className = 'meta-sep';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = ' · ';
        els.heroMeta.appendChild(sep);
      }
      if (place) {
        var b = document.createElement('span');
        b.className = 'meta-place';
        b.textContent = place;
        els.heroMeta.appendChild(b);
      }
    }

    renderContact(ev.contact_email, ev.contact_phone);

    if (ev.is_open === false) {
      state.eventClosed = true;
      setAlert(els.eventAlert, 'Registrations are closed for this dinner. Thank you for your interest.');
      els.submitBtn.disabled = true;
    } else if (ev.waitlist === true) {
      state.waitlist = true;
      setAlert(els.eventAlert, 'We are at capacity. New RSVPs join the waitlist, and we will reach out if a seat opens up.');
    }
  }

  function loadEvent() {
    if (DEMO) return;
    rpc('get_event', { p_slug: EVENT_SLUG }).then(renderEvent).catch(function () {
      /* Keep the hard-coded defaults; never break the page. */
    });
  }

  /* -------------------------------------------------------------- referral */

  function getRefToken() {
    try {
      var t = new URLSearchParams(window.location.search).get('r');
      t = trim(t);
      return t && t.length <= 200 ? t : null;
    } catch (e) { return null; }
  }

  function setIfEmpty(id, value) {
    var el = $(id);
    if (el && !trim(el.value) && trim(value)) el.value = trim(value);
  }

  function applyReferral(ref) {
    var refName = trim(ref.referrer_name);
    var refCompany = trim(ref.referrer_company);
    if (refName) {
      // One wrapper span so the flex badge keeps the sentence on a single text line.
      var wrap = document.createElement('span');
      wrap.appendChild(document.createTextNode('Recommended by '));
      var strong = document.createElement('strong');
      strong.textContent = refName;
      wrap.appendChild(strong);
      if (refCompany) wrap.appendChild(document.createTextNode(', ' + refCompany));
      els.refBadge.textContent = '';
      els.refBadge.appendChild(wrap);
      show(els.refBadge);
    }
    setIfEmpty('full_name', ref.name);
    setIfEmpty('email', ref.email);
    setIfEmpty('phone', ref.phone);

    els.friendToggleText.textContent = 'Know another finance leader? Bring one along (optional)';
    els.friendHint.textContent = 'You can recommend one fellow CFO too. We\'ll send them a personal invite from Volopay.';
  }

  function loadReferral() {
    var token = getRefToken();
    if (!token || DEMO) return;
    state.refToken = token; // keep immediately; server ignores invalid tokens
    rpc('get_referral', { p_token: token }).then(function (ref) {
      if (ref && typeof ref === 'object' && (!ref.event_slug || ref.event_slug === EVENT_SLUG)) {
        state.refToken = token;
        applyReferral(ref);
      }
    }).catch(function () { /* invalid/unreachable token: ignore silently */ });
  }

  /* --------------------------------------------------------- friend toggle */

  function setFriendOpen(open, focusFirst) {
    els.friendToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    els.friendFields.hidden = !open;
    if (open && focusFirst) $('friend_name').focus();
  }

  els.friendToggle.addEventListener('click', function () {
    var open = els.friendToggle.getAttribute('aria-expanded') !== 'true';
    setFriendOpen(open, open);
  });

  /* ------------------------------------------------------------ validation */

  var TEXT_FIELDS = ['full_name', 'email', 'phone', 'company', 'designation',
    'friend_name', 'friend_email', 'friend_phone'];

  function fieldEl(name) {
    if (name === 'diet' || name === 'alcohol') return $(name + '-group');
    return $(name);
  }

  function fieldWrap(name) {
    var el = fieldEl(name);
    while (el && el !== form) {
      if (el.classList && el.classList.contains('field')) return el;
      el = el.parentNode;
    }
    return null;
  }

  // Remember each control's original aria-describedby so we can add/remove the error id.
  function baseDescribedBy(el) {
    if (el.dataset.baseDescribedby == null) {
      el.dataset.baseDescribedby = el.getAttribute('aria-describedby') || '';
    }
    return el.dataset.baseDescribedby;
  }

  function setFieldError(name, message) {
    var el = fieldEl(name);
    var wrap = fieldWrap(name);
    var err = $(name + '-error');
    if (!el || !wrap || !err) return;
    var base = baseDescribedBy(el);
    if (message) {
      wrap.classList.add('has-error');
      err.textContent = message;
      el.setAttribute('aria-invalid', 'true');
      el.setAttribute('aria-describedby', trim(base + ' ' + err.id));
    } else {
      wrap.classList.remove('has-error');
      err.textContent = '';
      el.removeAttribute('aria-invalid');
      if (base) el.setAttribute('aria-describedby', base); else el.removeAttribute('aria-describedby');
    }
  }

  function val(id) { var el = $(id); return el ? el.value : ''; }

  function radioVal(name) {
    var checked = form.querySelector('input[name="' + name + '"]:checked');
    return checked ? checked.value : '';
  }

  function friendPresent() {
    return !!(trim(val('friend_name')) || trim(val('friend_email')) || trim(val('friend_phone')));
  }

  // Returns an error message, or '' if valid. Mirrors the server rules exactly.
  function validateField(name) {
    var v, n;
    switch (name) {
      case 'full_name':
        n = trim(val('full_name')).length;
        return n < 2 ? MSG.full_name : (n > 120 ? MSG.full_name_long : '');
      case 'email':
        return isEmail(normalizeEmail(val('email'))) ? '' : MSG.email;
      case 'phone':
        return normalizePhone(val('phone')) ? '' : MSG.phone;
      case 'company':
        n = trim(val('company')).length;
        return n < 2 ? MSG.company : (n > 150 ? MSG.company_long : '');
      case 'designation':
        return trim(val('designation')).length > 120 ? MSG.designation : '';
      case 'diet':
        v = radioVal('diet');
        return v === 'veg' || v === 'non_veg' ? '' : MSG.diet;
      case 'alcohol':
        v = radioVal('alcohol');
        return v === 'yes' || v === 'no' ? '' : MSG.alcohol;
      case 'consent':
        return $('consent').checked ? '' : MSG.consent;
      case 'friend_name':
        if (!friendPresent()) return '';
        n = trim(val('friend_name')).length;
        return n < 2 ? MSG.friend_name : (n > 120 ? MSG.friend_name_long : '');
      case 'friend_email':
        if (!friendPresent()) return '';
        return isEmail(normalizeEmail(val('friend_email'))) ? '' : MSG.friend_email;
      case 'friend_phone':
        if (!trim(val('friend_phone'))) return '';
        return normalizePhone(val('friend_phone')) ? '' : MSG.friend_phone;
      default:
        return '';
    }
  }

  var ORDER = ['full_name', 'email', 'phone', 'company', 'designation', 'diet', 'alcohol',
    'friend_name', 'friend_email', 'friend_phone', 'consent'];

  function focusField(name) {
    if (name.indexOf('friend_') === 0) setFriendOpen(true, false);
    var target;
    if (name === 'diet' || name === 'alcohol') {
      target = form.querySelector('input[name="' + name + '"]:checked') ||
        form.querySelector('input[name="' + name + '"]');
    } else {
      target = $(name);
    }
    if (target) {
      focusNoScroll(target);
      scrollTo(target, 'center');
    }
  }

  function validateAll() {
    var firstBad = null;
    ORDER.forEach(function (name) {
      var msg = validateField(name);
      setFieldError(name, msg);
      if (msg && !firstBad) firstBad = name;
    });
    return firstBad;
  }

  // Blur: validate once the user has interacted. Input: clear/refresh errors live.
  var dirty = {};
  // When the user presses the submit button, the field blur fires first. Showing an error at that
  // moment shifts the layout and the click can miss the button, so skip blur validation then
  // (submit validates everything anyway).
  var pressingSubmit = false;
  function clearPressing() { setTimeout(function () { pressingSubmit = false; }, 0); }
  els.submitBtn.addEventListener('pointerdown', function () { pressingSubmit = true; });
  els.submitBtn.addEventListener('mousedown', function () { pressingSubmit = true; });
  document.addEventListener('pointerup', clearPressing, true);
  document.addEventListener('mouseup', clearPressing, true);
  document.addEventListener('pointercancel', clearPressing, true);

  TEXT_FIELDS.forEach(function (name) {
    var el = $(name);
    if (!el) return;
    el.addEventListener('blur', function () {
      if (pressingSubmit) return;
      // Don't nag about an empty field the user merely tabbed past without typing.
      if (!dirty[name] && !trim(el.value)) return;
      dirty[name] = true;
      setFieldError(name, validateField(name));
      if (name.indexOf('friend_') === 0) refreshFriendErrors(name);
    });
    el.addEventListener('input', function () {
      dirty[name] = true;
      var wrap = fieldWrap(name);
      if (wrap && wrap.classList.contains('has-error')) setFieldError(name, validateField(name));
      if (name.indexOf('friend_') === 0) refreshFriendErrors(name);
    });
  });

  // Friend fields depend on each other (any non-empty makes name+email required).
  function refreshFriendErrors(except) {
    ['friend_name', 'friend_email', 'friend_phone'].forEach(function (n) {
      if (n === except) return;
      var wrap = fieldWrap(n);
      if (wrap && wrap.classList.contains('has-error')) setFieldError(n, validateField(n));
    });
  }

  ['diet', 'alcohol'].forEach(function (name) {
    Array.prototype.forEach.call(form.querySelectorAll('input[name="' + name + '"]'), function (r) {
      r.addEventListener('change', function () { setFieldError(name, validateField(name)); });
    });
  });

  $('consent').addEventListener('change', function () {
    var wrap = fieldWrap('consent');
    if (wrap && wrap.classList.contains('has-error')) setFieldError('consent', validateField('consent'));
  });

  /* --------------------------------------------------------------- payload */

  function buildPayload() {
    var friend = null;
    if (friendPresent()) {
      friend = {
        name: trim(val('friend_name')),
        email: normalizeEmail(val('friend_email')),
        phone: trim(val('friend_phone')) ? normalizePhone(val('friend_phone')) : ''
      };
    }
    return {
      event: EVENT_SLUG,
      full_name: trim(val('full_name')),
      email: normalizeEmail(val('email')),
      phone: normalizePhone(val('phone')),
      company: trim(val('company')),
      designation: trim(val('designation')) || null,
      diet: radioVal('diet'),
      alcohol: radioVal('alcohol') === 'yes',
      consent: $('consent').checked === true,
      ref: state.refToken || null,
      website: val('website'),
      friend: friend
    };
  }

  /* ---------------------------------------------------------------- submit */

  function setLoading(on) {
    state.submitting = on;
    els.submitBtn.disabled = on || state.eventClosed;
    els.submitBtn.classList.toggle('is-loading', on);
    els.submitBtn.setAttribute('aria-busy', on ? 'true' : 'false');
    $('submit-label').textContent = on ? 'Reserving…' : 'Reserve my seat';
  }

  function showFormError(text) {
    setAlert(els.formAlert, text);
    if (text) {
      focusNoScroll(els.formAlert);
      scrollTo(els.formAlert, 'center');
    }
  }

  function demoRegister(p) {
    return sleep(700).then(function () {
      var referral = null;
      if (p.friend) referral = p.friend.email === p.email ? 'self' : 'sent';
      return {
        ok: true,
        registration_id: 'demo',
        status: 'registered',
        already_registered: false,
        referral: referral
      };
    });
  }

  function handleError(res) {
    var code = res && res.error;
    if (code === 'invalid_input' && res.field && $(res.field + '-error')) {
      var msg = MSG[res.field] || 'Please check this field.';
      setFieldError(res.field, msg);
      focusField(res.field);
      setAlert(els.formAlert, '');
      return;
    }
    if (code === 'rate_limited') {
      showFormError('Too many attempts. Please wait a few minutes and try again.');
      return;
    }
    if (code === 'event_closed') {
      state.eventClosed = true;
      showFormError('Registrations are closed for this dinner. Thank you for your interest.');
      return;
    }
    showFormError('Something went wrong on our side, please try again. Your details are still here.');
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (state.submitting) return;
    setAlert(els.formAlert, '');

    if (state.eventClosed) {
      showFormError('Registrations are closed for this dinner. Thank you for your interest.');
      return;
    }

    var bad = validateAll();
    if (bad) { focusField(bad); return; }

    var payload = buildPayload();
    setLoading(true);

    var call = DEMO ? demoRegister(payload) : rpc('register', { p: payload });
    call.then(function (res) {
      if (res && res.ok === true) {
        showSuccess(payload, res);
      } else {
        handleError(res);
      }
    }).catch(function () {
      handleError(null);
    }).then(function () {
      setLoading(false);
    });
  });

  /* --------------------------------------------------------------- success */

  function addSummaryRow(label, value) {
    if (!trim(value)) return;
    var li = document.createElement('li');
    li.className = 'summary-row';
    var s = document.createElement('span');
    s.textContent = label;
    var v = document.createElement('strong');
    v.textContent = value;
    li.appendChild(s);
    li.appendChild(v);
    els.summary.appendChild(li);
  }

  function referralMessage(outcome, friendName) {
    var f = friendName || 'your guest';
    switch (outcome) {
      case 'sent':
        return 'We\'ve sent ' + f + ' a personal invite. Thank you for the recommendation.';
      case 'already_registered':
        return 'Good news: ' + f + ' is already registered. See you both there!';
      case 'already_invited':
        return f + ' has already been invited by another guest, so we didn\'t send a second invite.';
      case 'limit_reached':
        return 'You\'ve already recommended a guest. Each attendee can bring along one fellow CFO, so we\'ve kept your original recommendation.';
      case 'self':
        return 'Looks like you recommended yourself. If you\'d like to bring a colleague, tap "Edit my response" and add their details.';
      default:
        return '';
    }
  }

  function showSuccess(p, res) {
    var waitlisted = res.status === 'waitlisted';
    els.successTitle.textContent = waitlisted
      ? 'You\'re on the waitlist, ' + firstName(p.full_name) + '.'
      : 'You\'re on the list, ' + firstName(p.full_name) + '.';

    var lede;
    if (res.already_registered) {
      lede = 'We\'ve updated your RSVP with the details below.';
    } else if (waitlisted) {
      lede = 'We\'re at capacity right now. We\'ll let you know as soon as a seat opens up.';
    } else {
      lede = 'Your seat at The CFO Dinner is reserved. We look forward to hosting you.';
    }
    els.successLede.textContent = lede;

    els.summary.textContent = '';
    addSummaryRow('Name', p.full_name);
    addSummaryRow('Email', p.email);
    addSummaryRow('Phone', p.phone);
    addSummaryRow('Company', p.company);
    addSummaryRow('Designation', p.designation);
    addSummaryRow('Food', p.diet === 'veg' ? 'Veg' : 'Non-veg');
    addSummaryRow('Drinks', p.alcohol ? 'Yes, please' : 'No, thanks');
    if (p.friend) addSummaryRow('Recommended', p.friend.name);

    var refText = referralMessage(res.referral, p.friend && p.friend.name);
    els.successReferral.textContent = refText;
    els.successReferral.hidden = !refText;

    els.successNote.textContent = res.already_registered
      ? 'We\'ve saved your changes. Your original confirmation email from Volopay still applies.'
      : 'A confirmation email is on its way from Volopay.';

    hide(els.refBadge);
    hide(form);
    show(els.success);
    focusNoScroll(els.successTitle);
    scrollTo(els.card, 'start');
  }

  els.editBtn.addEventListener('click', function () {
    hide(els.success);
    show(form);
    if (state.refToken && els.refBadge.textContent) show(els.refBadge);
    if (friendPresent()) setFriendOpen(true, false);
    focusNoScroll(els.formTitle);
    scrollTo(els.card, 'start');
  });

  /* ------------------------------------------------------------------ init */

  if (DEMO) {
    setAlert(els.demoAlert, 'Demo mode: this preview isn\'t connected to the RSVP service yet, so submissions are simulated and nothing is saved.');
  }
  loadEvent();
  loadReferral();
})();
