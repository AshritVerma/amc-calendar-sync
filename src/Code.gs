/**
 * AMC Calendar Sync
 * -----------------
 * Keeps your Google Calendar in step with your AMC Theatres emails:
 *   - A booking email (regular, A-List or Entourage) becomes a calendar event that
 *     starts at the showtime and ends when the movie actually ends
 *     (showtime + pre-show trailers + the movie's runtime).
 *   - A cancellation or a full refund email removes that event.
 *   - Gmail's own auto-added event for the same showing (which can't be edited)
 *     is removed so you don't see it twice. Turn this off in CONFIG if you prefer.
 *
 * It reads only emails from noreply@email.amctheatres.com and only touches
 * calendar events it can tie to an AMC order number. It never contacts AMC; the
 * only outside lookups are movie runtimes (TMDB if you add a key, else Wikipedia/Wikidata).
 *
 * Install: see README.md. In short: paste this file and appsscript.json into a
 * new Apps Script project, then run setup() once.
 */

const CONFIG = {
  // Calendar to write to. 'primary' is your main Google Calendar.
  CALENDAR_ID: 'primary',

  // AMC's listed showtime is when trailers start; the movie starts 25-30 minutes later.
  PRESHOW_MINUTES: 30,

  // Used when the runtime can't be looked up.
  DEFAULT_RUNTIME_MINUTES: 150,

  // Optional: a free TMDB API key (v3 key or v4 read access token) from
  // https://www.themoviedb.org/settings/api for the most accurate runtimes.
  // Better: leave this empty and add it under Project Settings > Script Properties
  // as TMDB_API_KEY, so the key never sits in your code.
  TMDB_API_KEY: '',

  // Exact runtimes (minutes) by movie title as AMC writes it. Wins over TMDB.
  RUNTIME_OVERRIDES: {
    // 'Avengers: Doomsday': 151,
  },

  // How far back to read AMC emails. Tickets can be bought (and cancelled) months
  // before the show, so keep this long. Parsed emails are cached, so it stays fast.
  LOOKBACK_DAYS: 400,

  // Remove Gmail's auto-created event for the same showing.
  REMOVE_GMAIL_EVENTS: true,

  // Event settings.
  PRIVATE: true,       // visibility: private
  SHOW_AS_BUSY: false, // false = "free", like Gmail's own reservation events

  // How often the sync runs (1, 5, 10, 15 or 30 minutes).
  RUN_EVERY_MINUTES: 10,

  // true = only log what would change; nothing is written.
  DRY_RUN: false,
};

const AMC_SENDER = 'noreply@email.amctheatres.com';
const TAG_KEY = 'amcOrder';
const PARSER_VERSION = 1; // bump to re-read cached emails after changing parseAmcEmail

// ---------------------------------------------------------------- entry points

/** Run once: installs the timer and does a first sync. */
function setup() {
  uninstall();
  ScriptApp.newTrigger('syncAmc').timeBased().everyMinutes(CONFIG.RUN_EVERY_MINUTES).create();
  syncAmc();
  console.log('AMC Calendar Sync installed: runs every ' + CONFIG.RUN_EVERY_MINUTES + ' minutes.');
}

/** Stops the automatic sync. Your calendar events stay as they are. */
function uninstall() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'syncAmc'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
}

/** Shows what a sync would do, without changing anything. */
function preview() {
  CONFIG.DRY_RUN = true;
  syncAmc();
}

/** The sync itself. Safe to run any number of times. */
function syncAmc() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const calId = CONFIG.CALENDAR_ID;
    const tz = Calendar.Calendars.get(calId).timeZone || Session.getScriptTimeZone();
    const orders = collectOrders_(tz);
    const now = Date.now();
    const log = [];

    // Showings that still have a live booking (e.g. after cancelling and rebooking new seats).
    const live = {};
    Object.keys(orders).forEach(function (n) {
      const o = orders[n];
      if (o.booking && !isCancelled_(o)) live[showKey_(o.booking)] = true;
    });

    // Only showings from the last week onward need calendar work; older ones are history.
    const since = now - 7 * 86400000;
    Object.keys(orders).forEach(function (orderNo) {
      const o = orders[orderNo];
      const when = (o.booking && o.booking.startMs) ||
        (o.refunds.filter(function (r) { return r.startMs; })[0] || {}).startMs;
      if (when && when < since) return;
      if (isCancelled_(o)) {
        removeOrder_(calId, tz, orderNo, o, live, log);
      } else if (o.booking && o.booking.startMs > now - 6 * 3600 * 1000) {
        ensureEvent_(calId, tz, o.booking, log);
      }
    });

    console.log(log.length ? log.join('\n') : 'No AMC changes.');
  } finally {
    lock.releaseLock();
  }
}

// ------------------------------------------------------------- reading emails

function collectOrders_(tz) {
  const query = 'from:' + AMC_SENDER + ' newer_than:' + CONFIG.LOOKBACK_DAYS + 'd';
  const messages = [];
  GmailApp.search(query, 0, 500).forEach(function (thread) {
    thread.getMessages().forEach(function (m) {
      if (m.getFrom().toLowerCase().indexOf(AMC_SENDER) !== -1) messages.push(m);
    });
  });
  messages.sort(function (a, b) { return a.getDate() - b.getDate(); });

  // Cache of parsed emails (AMC emails never change), so each run only reads new ones.
  const props = store_();
  const all = props.getProperties();
  const fresh = {};
  const orders = {};
  messages.forEach(function (m) {
    const key = 'msg' + PARSER_VERSION + ':' + m.getId();
    let parsed;
    if (key in all) {
      parsed = all[key] === '-' ? null : JSON.parse(all[key]);
    } else {
      parsed = parseAmcEmail(m.getSubject(), m.getBody(), tz);
      fresh[key] = parsed && parsed.order ? JSON.stringify(parsed) : '-';
    }
    if (!parsed || !parsed.order) return;
    const o = orders[parsed.order] = orders[parsed.order] || { refunds: [] };
    if (parsed.kind === 'booking') o.booking = parsed;
    else o.refunds.push(parsed);
  });
  if (!CONFIG.DRY_RUN && Object.keys(fresh).length) props.setProperties(fresh);
  return orders;
}

/**
 * Parses one AMC email. Returns
 *   {kind:'booking', order, conf, title, theatre, address, auditorium, seats, total,
 *    entourage, local:'YYYY-MM-DDTHH:mm:00', startMs}
 *   {kind:'cancel'|'refund', order, conf, title, local, startMs, amount}
 * or null for any other AMC email (marketing, A-List billing, ...).
 */
function parseAmcEmail(subject, html, tz) {
  subject = subject || '';
  const lines = htmlToLines(html);
  const isCancel = /cancel+ation/i.test(subject);
  const isRefund = /refund receipt/i.test(subject);
  const isBooking = !isCancel && !isRefund && /order number\s*\d+|reservation/i.test(subject);

  if (isCancel || isRefund) {
    const order = digits_(after_(lines, /^Order Number:?/i));
    if (!order) return null;
    const r = { kind: isCancel ? 'cancel' : 'refund', order: order,
      conf: digits_(after_(lines, /^Confirmation #:?/i)) };
    // AMC's refund emails repeat their totals in several blocks with differing numbers;
    // the largest refunded amount is the order-level figure.
    const amounts = [];
    lines.forEach(function (l) {
      if (/^(Refund Ticket Amount|Total Amount Refunded)|refunded to/i.test(l)) {
        (l.match(/\$\s*[\d,]+\.\d{2}/g) || []).forEach(function (a) { amounts.push(parseFloat(a.replace(/[$,\s]/g, ''))); });
      }
    });
    r.amount = amounts.length ? Math.max.apply(null, amounts) : null;
    // "Avengers: Doomsday" / "12/22/2026 22:15"
    for (let i = 1; i < lines.length; i++) {
      const m = lines[i].match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})$/);
      if (m) {
        r.title = lines[i - 1];
        r.local = isoLocal_(+m[3], +m[1], +m[2], +m[4], +m[5]);
        r.startMs = toMs_(r.local, tz);
        break;
      }
    }
    return r;
  }

  if (!isBooking) return null;
  const order = digits_((subject.match(/Order Number\s*(\d+)/i) || [])[1] || after_(lines, /^Order Number:?/i));
  if (!order) return null;

  // "Avengers: Doomsday" / "6:30 PM 12/19/2026" / "AMC South Bay Center 12"
  let idx = -1, m = null;
  for (let i = 1; i < lines.length; i++) {
    m = lines[i].match(/^(\d{1,2}):(\d{2})\s*([AP])M\s+(\d{1,2})\/(\d{1,2})\/(\d{4})$/i);
    if (m) { idx = i; break; }
  }
  if (idx < 0) return null;
  let hour = +m[1] % 12;
  if (m[3].toUpperCase() === 'P') hour += 12;
  const b = {
    kind: 'booking',
    order: order,
    entourage: /entourage/i.test(subject),
    conf: digits_(after_(lines, /^Ticket Confirmation#?:?/i)),
    title: lines[idx - 1],
    theatre: lines[idx + 1] || '',
    auditorium: after_(lines, /^Auditorium:?/i),
    seats: after_(lines, /^Reserved Seats:?/i),
    total: parseFloat((after_(lines, /^Total Amount:?/i) || '').replace(/[^0-9.]/g, '')) || 0,
  };
  b.local = isoLocal_(+m[6], +m[4], +m[5], hour, +m[2]);
  b.startMs = toMs_(b.local, tz);

  // Street address: the theatre name appears again under "Theatre Information".
  const ti = lines.findIndex(function (l) { return /^Theatre Information$/i.test(l); });
  if (ti >= 0) {
    for (let j = ti + 1; j < Math.min(lines.length - 2, ti + 6); j++) {
      if (lines[j] === b.theatre && /,\s*[A-Z]{2}\s+\d{5}/.test(lines[j + 2])) {
        b.address = lines[j + 1] + ', ' + lines[j + 2];
        break;
      }
    }
  }
  return b;
}

function isCancelled_(o) {
  return o.refunds.some(function (r) {
    if (r.kind === 'cancel') return true;
    // A refund receipt cancels the showing only when it covers the whole order.
    if (!o.booking || r.amount == null) return true;
    return r.amount >= o.booking.total - 0.01;
  });
}

// ----------------------------------------------------------- writing calendar

function ensureEvent_(calId, tz, b, log) {
  const existing = findOrderEvents_(calId, b.order);
  const props = store_();

  if (!existing.length) {
    if (props.getProperty('created:' + b.order)) return; // you deleted it yourself; leave it gone
    const runtime = runtimeFor_(b.title);
    const endLocal = addMinutes_(b.local, CONFIG.PRESHOW_MINUTES + runtime.minutes);
    const ev = {
      summary: b.title,
      location: [b.theatre, b.address].filter(String).join(', '),
      description: describe_(b, runtime, endLocal),
      start: { dateTime: b.local, timeZone: tz },
      end: { dateTime: endLocal, timeZone: tz },
      visibility: CONFIG.PRIVATE ? 'private' : 'default',
      transparency: CONFIG.SHOW_AS_BUSY ? 'opaque' : 'transparent',
      reminders: { useDefault: true },
      extendedProperties: { private: { amcOrder: b.order, amcSync: '1' } },
    };
    log.push('Added ' + b.title + ' ' + b.local.replace('T', ' ') + ' \u2192 ' + endLocal.slice(11) +
      ' (order ' + b.order + ', runtime ' + fmtRuntime_(runtime.minutes) + (runtime.estimated ? ', estimated' : '') + ')');
    if (!CONFIG.DRY_RUN) {
      Calendar.Events.insert(ev, calId, { sendUpdates: 'none' });
      props.setProperty('created:' + b.order, String(Date.now()));
    }
  } else {
    // Adopt events made before this tool (matched by "Order <number>" in the description).
    existing.forEach(function (ev) {
      const p = (ev.extendedProperties && ev.extendedProperties.private) || {};
      if (p[TAG_KEY] !== b.order) {
        log.push('Linked existing event "' + ev.summary + '" to order ' + b.order);
        if (!CONFIG.DRY_RUN) {
          Calendar.Events.patch({ extendedProperties: { private: { amcOrder: b.order } } }, calId, ev.id, { sendUpdates: 'none' });
          props.setProperty('created:' + b.order, String(Date.now()));
        }
      }
    });
  }

  if (CONFIG.REMOVE_GMAIL_EVENTS) removeGmailEvents_(calId, b, log);
}

function removeOrder_(calId, tz, orderNo, o, live, log) {
  findOrderEvents_(calId, orderNo).forEach(function (ev) {
    log.push('Removed cancelled ' + ev.summary + ' (order ' + orderNo + ')');
    if (!CONFIG.DRY_RUN) Calendar.Events.remove(calId, ev.id, { sendUpdates: 'none' });
  });
  const showing = o.booking || o.refunds.filter(function (r) { return r.startMs; })[0];
  if (showing && !live[showKey_(showing)]) removeGmailEvents_(calId, showing, log);
}

function showKey_(s) { return s.startMs + '|' + norm_(s.title || ''); }

/** Events tagged with the order number, plus older ones that mention "Order <number>". */
function findOrderEvents_(calId, orderNo) {
  const seen = {}, out = [];
  function add(items) {
    (items || []).forEach(function (ev) {
      if (!seen[ev.id] && ev.status !== 'cancelled') { seen[ev.id] = 1; out.push(ev); }
    });
  }
  add(Calendar.Events.list(calId, { privateExtendedProperty: TAG_KEY + '=' + orderNo, maxResults: 20 }).items);
  const since = new Date(Date.now() - CONFIG.LOOKBACK_DAYS * 86400000).toISOString();
  add((Calendar.Events.list(calId, { q: orderNo, timeMin: since, singleEvents: true, maxResults: 20 }).items || [])
    .filter(function (ev) {
      return ev.eventType !== 'fromGmail' && new RegExp('Order\\s*#?\\s*' + orderNo + '\\b').test(ev.description || '');
    }));
  return out;
}

/** Gmail's own auto-added event for the same showing (same start time, same movie). */
function removeGmailEvents_(calId, showing, log) {
  if (!showing.startMs) return;
  const items = Calendar.Events.list(calId, {
    timeMin: new Date(showing.startMs - 60000).toISOString(),
    timeMax: new Date(showing.startMs + 60000).toISOString(),
    eventTypes: ['fromGmail'], singleEvents: true, maxResults: 20,
  }).items || [];
  const want = norm_(showing.title || '');
  items.forEach(function (ev) {
    const start = new Date(ev.start.dateTime || ev.start.date).getTime();
    if (Math.abs(start - showing.startMs) > 60000) return;
    const name = norm_(ev.summary || '');
    if (want && name.indexOf(want) === -1 && want.indexOf(name) === -1) return;
    log.push('Removed Gmail duplicate of ' + ev.summary);
    if (!CONFIG.DRY_RUN) {
      try { Calendar.Events.remove(calId, ev.id, { sendUpdates: 'none' }); }
      catch (e) { log.push('  (Google would not remove it: ' + e.message + ')'); }
    }
  });
}

function describe_(b, runtime, endLocal) {
  const kind = b.entourage ? 'AMC A-List Entourage' : 'AMC';
  const lines = [
    kind + ' \u00b7 Order ' + b.order + (b.conf ? ' \u00b7 Ticket conf. ' + b.conf : ''),
    [b.auditorium ? 'Auditorium ' + b.auditorium : '', b.seats ? 'Seats ' + b.seats : ''].filter(String).join(' \u00b7 '),
    '',
    'Showtime is when trailers start; the movie starts ~25\u201330 min later. Runtime ' + fmtRuntime_(runtime.minutes) +
      (runtime.estimated ? ' (estimated)' : '') + ' \u2192 out ~' + fmt12_(endLocal) + '.',
    '',
    'Added by AMC Calendar Sync. Cancel or refund the order and this event is removed.',
  ];
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

// --------------------------------------------------------------------- runtime

function runtimeFor_(title) {
  if (CONFIG.RUNTIME_OVERRIDES[title]) return { minutes: CONFIG.RUNTIME_OVERRIDES[title], estimated: false };
  const props = store_();
  const cached = props.getProperty('rt:' + title);
  if (cached) return { minutes: +cached, estimated: false };
  let found = null;
  try { found = tmdbRuntime_(title) || wikipediaRuntime_(title) || wikidataRuntime_(title); } catch (e) { console.log('Runtime lookup failed: ' + e.message); }
  if (found) {
    props.setProperty('rt:' + title, String(found));
    return { minutes: found, estimated: false };
  }
  return { minutes: CONFIG.DEFAULT_RUNTIME_MINUTES, estimated: true };
}

function tmdbRuntime_(title) {
  const key = CONFIG.TMDB_API_KEY || PropertiesService.getScriptProperties().getProperty('TMDB_API_KEY');
  if (!key) return null;
  const bearer = key.length > 40;
  function get(path, params) {
    const qs = Object.keys(params).map(function (k) { return k + '=' + encodeURIComponent(params[k]); });
    if (!bearer) qs.push('api_key=' + encodeURIComponent(key));
    const res = UrlFetchApp.fetch('https://api.themoviedb.org/3' + path + '?' + qs.join('&'), {
      muteHttpExceptions: true,
      headers: bearer ? { Authorization: 'Bearer ' + key } : {},
    });
    return res.getResponseCode() === 200 ? JSON.parse(res.getContentText()) : null;
  }
  const res = get('/search/movie', { query: cleanTitle(title), include_adult: 'false' });
  const hit = res && res.results && res.results[0];
  if (!hit) return null;
  const movie = get('/movie/' + hit.id, {});
  return movie && movie.runtime ? movie.runtime : null;
}

/** Keyless: the "Running time" in the film's English Wikipedia infobox. */
function wikipediaRuntime_(title) {
  const want = cleanTitle(title);
  const api = 'https://en.wikipedia.org/w/api.php?format=json&';
  const get = function (qs) {
    const res = UrlFetchApp.fetch(api + qs, { muteHttpExceptions: true, headers: { 'User-Agent': 'amc-calendar-sync (Google Apps Script)' } });
    return res.getResponseCode() === 200 ? JSON.parse(res.getContentText()) : null;
  };
  const s = get('action=query&list=search&srlimit=5&srsearch=' + encodeURIComponent(want + ' film'));
  const hits = (s && s.query && s.query.search) || [];
  for (let i = 0; i < hits.length; i++) {
    const page = hits[i].title;
    if (norm_(page.replace(/\s*\([^)]*film\)$/i, '')) !== norm_(want)) continue;
    const p = get('action=parse&prop=wikitext&redirects=1&page=' + encodeURIComponent(page));
    const wt = p && p.parse && p.parse.wikitext && p.parse.wikitext['*'];
    if (!wt || !/\{\{\s*Infobox film/i.test(wt)) continue;
    const line = (wt.match(/\|\s*runtime\s*=\s*([^\n]*)/i) || [])[1] || '';
    const n = line.replace(/<ref[\s\S]*?(<\/ref>|\/>)/gi, '').match(/(\d{2,3})/);
    if (n && +n[1] > 40 && +n[1] < 300) return +n[1];
  }
  return null;
}

/** Keyless fallback: Wikidata's "duration" for the newest film with this exact English title. */
function wikidataRuntime_(title) {
  const name = cleanTitle(title).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const sparql = 'SELECT ?dur ?date WHERE { ?film wdt:P31 wd:Q11424; rdfs:label "' + name + '"@en; ' +
    'p:P2047/psv:P2047 [wikibase:quantityAmount ?dur; wikibase:quantityUnit wd:Q7727]. ' +
    'OPTIONAL { ?film wdt:P577 ?date } } ORDER BY DESC(?date) LIMIT 1';
  const res = UrlFetchApp.fetch('https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(sparql), {
    muteHttpExceptions: true, headers: { 'User-Agent': 'amc-calendar-sync (Google Apps Script)' },
  });
  if (res.getResponseCode() !== 200) return null;
  const row = JSON.parse(res.getContentText()).results.bindings[0];
  const min = row ? Math.round(parseFloat(row.dur.value)) : 0;
  return min > 40 && min < 300 ? min : null;
}

/** "Spider-Man: (Brand New) Brand New Day" -> "Spider-Man: Brand New Day"; drops format tags. */
function cleanTitle(title) {
  return String(title)
    .replace(/\((?:brand new|re-?release|\d{4}|[^)]*anniversary[^)]*)\)/ig, ' ')
    .replace(/\s*[-:\u2013]\s*(?:the\s+)?(?:imax|dolby|prime|reald|3d|4dx|screenx)(?:\s+experience)?\b.*$/i, '')
    .replace(/\b(?:opening night|early access|fan event|fan first premiere|sneak peek)\b.*$/i, '')
    .replace(/\s{2,}/g, ' ').replace(/[\s:\u2013-]+$/, '').trim();
}

// --------------------------------------------------------------------- helpers

/**
 * The script's own bookkeeping (parsed-email cache, runtimes, events it made) lives in
 * User Properties, so Project Settings > Script Properties stays free for your settings
 * such as TMDB_API_KEY. Older versions kept it in Script Properties; move it once.
 */
function store_() {
  const user = PropertiesService.getUserProperties();
  if (!store_.migrated) {
    store_.migrated = true;
    const sp = PropertiesService.getScriptProperties();
    const old = sp.getProperties(), move = {};
    Object.keys(old).forEach(function (k) { if (/^(msg\d*:|created:|rt:)/.test(k)) move[k] = old[k]; });
    if (Object.keys(move).length) {
      user.setProperties(move);
      Object.keys(move).forEach(function (k) { sp.deleteProperty(k); });
    }
  }
  return user;
}

/** HTML email -> trimmed, non-empty lines of text. */
function htmlToLines(html) {
  let t = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|td|th|tr|li|h[1-6]|table|tbody|center)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  t = t.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, function (all, code) {
    const named = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", zwnj: '', zwj: '',
      mdash: '\u2014', ndash: '\u2013', trade: '\u2122', reg: '\u00ae', copy: '\u00a9', rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', hellip: '\u2026' };
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return n === 8209 ? '-' : String.fromCharCode(n);
    }
    const k = code.toLowerCase();
    return k in named ? named[k] : all;
  });
  return t.split('\n')
    .map(function (s) { return s.replace(/[\s\u200b-\u200d\u00a0\ufeff]+/g, ' ').trim(); })
    .filter(Boolean);
}

/** Value after a label: rest of the same line, or the next line. */
function after_(lines, labelRe) {
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(labelRe);
    if (m) {
      const rest = lines[i].slice(m.index + m[0].length).replace(/^[:\s]+/, '').trim();
      return rest || lines[i + 1] || '';
    }
  }
  return '';
}

function digits_(s) { const m = String(s || '').match(/\d{6,}/); return m ? m[0] : ''; }
function pad_(n) { return (n < 10 ? '0' : '') + n; }
function isoLocal_(y, mo, d, h, mi) { return y + '-' + pad_(mo) + '-' + pad_(d) + 'T' + pad_(h) + ':' + pad_(mi) + ':00'; }

function addMinutes_(local, minutes) {
  const p = local.match(/(\d+)-(\d+)-(\d+)T(\d+):(\d+)/);
  const t = new Date(Date.UTC(+p[1], +p[2] - 1, +p[3], +p[4], +p[5]) + minutes * 60000);
  return isoLocal_(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), t.getUTCHours(), t.getUTCMinutes());
}

function toMs_(local, tz) {
  return Utilities.parseDate(local, tz, "yyyy-MM-dd'T'HH:mm:ss").getTime();
}

function fmtRuntime_(min) { return Math.floor(min / 60) + 'h ' + (min % 60) + 'm'; }
function fmt12_(local) {
  const h = +local.slice(11, 13), m = local.slice(14, 16);
  return ((h % 12) || 12) + ':' + m + (h < 12 ? ' AM' : ' PM');
}
function norm_(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
