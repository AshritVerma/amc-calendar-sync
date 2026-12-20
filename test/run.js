// Local test: runs Code.gs against real AMC email fixtures with fake Gmail/Calendar services.
const fs = require('fs'), vm = require('vm'), path = require('path');
const assert = require('assert');

function tzParse(local, tz) { // local 'YYYY-MM-DDTHH:mm:ss' in tz -> Date
  const guess = new Date(local + 'Z');
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(guess);
  const g = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const asIfUtc = Date.UTC(g.year, g.month - 1, g.day, g.hour, g.minute, g.second);
  return new Date(guess.getTime() - (asIfUtc - guess.getTime()));
}

function makeEnv(fixtures, nowIso, calEvents) {
  const props = {};
  let nextId = 1;
  const events = calEvents;
  const ctx = {
    console: { log: (...a) => ctx.__logs.push(a.join(' ')) }, __logs: [],
    Date: class extends Date { constructor(...a) { if (a.length) super(...a); else super(nowIso); } static now() { return new Date(nowIso).getTime(); } },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Session: { getScriptTimeZone: () => 'America/New_York' },
    Utilities: { parseDate: (s, tz) => tzParse(s, tz) },
    PropertiesService: { getUserProperties: () => ({ getProperty: k => props[k] || null, setProperty: (k, v) => { props[k] = v; }, getProperties: () => ({ ...props }), setProperties: o => Object.assign(props, o) }), getScriptProperties: () => ({ deleteProperty() {}, getProperty: k => props[k] || null, setProperty: (k, v) => { props[k] = v; }, getProperties: () => ({ ...props }), setProperties: o => Object.assign(props, o) }) },
    UrlFetchApp: { fetch: () => { throw new Error('no network in test'); } },
    GmailApp: { search: () => fixtures.map((f, i) => ({ getMessages: () => [{ getId: () => 'id' + i + '-' + f.subject.length + '-' + f.html.length, getFrom: () => 'AMC Theatres <noreply@email.amctheatres.com>', getDate: () => new Date(f.date), getSubject: () => f.subject, getBody: () => f.html }] })) },
    Calendar: {
      Calendars: { get: () => ({ timeZone: 'America/New_York' }) },
      Events: {
        list: (cal, o) => {
          let items = events.filter(e => e.status !== 'cancelled');
          if (o.privateExtendedProperty) { const [k, v] = o.privateExtendedProperty.split('='); items = items.filter(e => ((e.extendedProperties || {}).private || {})[k] === v); }
          if (o.q) items = items.filter(e => JSON.stringify(e).includes(o.q));
          if (o.eventTypes) items = items.filter(e => o.eventTypes.includes(e.eventType));
          if (o.timeMin && o.timeMax) items = items.filter(e => { const s = new Date(e.start.dateTime).getTime(); return s >= new Date(o.timeMin) && s <= new Date(o.timeMax); });
          return { items };
        },
        insert: (ev) => { ev = { ...ev, id: 'new' + nextId++, eventType: 'default', status: 'confirmed', start: { dateTime: tzParse(ev.start.dateTime, ev.start.timeZone).toISOString() , local: ev.start.dateTime}, endLocal: ev.end.dateTime }; events.push(ev); return ev; },
        patch: (p, cal, id) => { const e = events.find(x => x.id === id); Object.assign(e, p); return e; },
        remove: (cal, id) => { const e = events.find(x => x.id === id); e.status = 'cancelled'; },
      },
    },
  };
  ctx.ScriptApp = {};
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/Code.gs'), 'utf8') + '\nthis.CONFIG = CONFIG;', ctx);
  return { ctx, events, props };
}

const fx = [1, 2, 3, 4].map(i => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/' + i + '.json'))));

// 1) Parsing
{
  const { ctx } = makeEnv([], '2026-12-10T12:00:00Z', []);
  const b = ctx.parseAmcEmail(fx[0].subject, fx[0].html, 'America/New_York');
  console.log('booking:', JSON.stringify(b));
  assert.equal(b.kind, 'booking'); assert.equal(b.order, '1300000001'); assert.equal(b.conf, '0200000001');
  assert.equal(b.title, 'Avengers: Doomsday'); assert.equal(b.theatre, 'AMC South Bay Center 12');
  assert.equal(b.local, '2026-12-19T18:30:00'); assert.equal(b.total, 51.18);
  assert.equal(b.auditorium, '2'); assert.equal(b.seats, 'E12, E13');
  assert.equal(b.address, '25 District Avenue, Dorchester, MA 02125');

  const e = ctx.parseAmcEmail(fx[1].subject, fx[1].html, 'America/New_York');
  console.log('entourage:', JSON.stringify(e));
  assert.equal(e.entourage, true); assert.equal(e.title, 'Wild Horse Nine'); assert.equal(e.local, '2026-12-16T16:30:00');
  assert.equal(e.seats, 'G8, G9'); assert.equal(e.address, '22 Flutie Pass, Framingham, MA 01701');

  const c = ctx.parseAmcEmail(fx[2].subject, fx[2].html, 'America/New_York');
  console.log('cancel:', JSON.stringify(c));
  assert.equal(c.kind, 'cancel'); assert.equal(c.order, '1300000003'); assert.equal(c.local, '2026-12-22T22:15:00');
  assert.equal(c.title, 'Avengers: Doomsday');

  const r = ctx.parseAmcEmail(fx[3].subject, fx[3].html, 'America/New_York');
  console.log('refund:', JSON.stringify(r));
  assert.equal(r.kind, 'refund'); assert.equal(r.order, '1300000001'); assert.equal(r.amount, 51.18); assert.equal(c.amount, 44.98);

  assert.equal(ctx.cleanTitle('Spider-Man: (Brand New) Brand New Day'), 'Spider-Man: Brand New Day');
  assert.equal(ctx.cleanTitle('Avatar: Fire and Ash: The IMAX 3D Experience'), 'Avatar: Fire and Ash');
}

// 2) Booking → event (with Gmail dup removed); then refund → event removed.
{
  const gmailDup = { id: 'g1', eventType: 'fromGmail', status: 'confirmed', summary: 'Avengers: Doomsday', start: { dateTime: '2026-12-19T18:30:00-05:00' } };
  const { ctx, events } = makeEnv([fx[0]], '2026-12-14T12:00:00Z', [gmailDup]);
  ctx.CONFIG.RUNTIME_OVERRIDES['Avengers: Doomsday'] = 151;
  ctx.syncAmc();
  console.log(ctx.__logs.join('\n'));
  const mine = events.filter(e => e.status !== 'cancelled' && e.eventType === 'default');
  assert.equal(mine.length, 1); assert.equal(mine[0].endLocal, '2026-12-19T21:31:00');
  assert.equal(events.find(e => e.id === 'g1').status, 'cancelled');
  // idempotent
  ctx.__logs.length = 0; ctx.syncAmc(); assert.deepEqual(ctx.__logs, ['No AMC changes.']);

  // refund arrives
  const env2 = makeEnv([fx[0], fx[3]], '2026-12-19T23:00:00Z', events);
  env2.ctx.syncAmc();
  console.log(env2.ctx.__logs.join('\n'));
  assert.equal(events.filter(e => e.status !== 'cancelled').length, 0);
}

// 3) Legacy event (made by the old task) gets removed on cancellation, even after showtime.
{
  const legacy = { id: 'L1', eventType: 'default', status: 'confirmed', summary: 'Wild Horse Nine', description: 'AMC A-List Entourage (organized by Sam) · Order 1300000002 · Ticket conf. 0200000002', start: { dateTime: '2026-12-16T16:30:00-05:00' } };
  const cancelWild = { ...fx[2], subject: 'Your A-List Reservation Cancelation', html: fx[2].html.split('1300000003').join('1300000002') };
  const { ctx, events } = makeEnv([fx[1], cancelWild], '2026-12-20T07:00:00Z', [legacy]);
  ctx.syncAmc();
  console.log(ctx.__logs.join('\n'));
  assert.equal(events[0].status, 'cancelled');
}

// 4) Partial refund keeps the event.
{
  const partial = { ...fx[3], html: fx[3].html.split('51.18').join('25.59') };
  const { ctx, events } = makeEnv([fx[0], partial], '2026-12-14T12:00:00Z', []);
  ctx.CONFIG.RUNTIME_OVERRIDES['Avengers: Doomsday'] = 151;
  ctx.syncAmc();
  console.log(ctx.__logs.join('\n'));
  assert.equal(events.filter(e => e.status !== 'cancelled').length, 1);
}
// 5) Cancel and rebook the same showing: Gmail's event is not removed for the cancelled order.
{
  const gmail = { id: 'g2', eventType: 'fromGmail', status: 'confirmed', summary: 'Wild Horse Nine', start: { dateTime: '2026-12-16T16:30:00-05:00' } };
  const rebook = { ...fx[1], date: '2026-12-12T10:00:00Z', subject: fx[1].subject.replace('1300000002', '1300000009'), html: fx[1].html.split('1300000002').join('1300000009') };
  const cancelOld = { ...fx[2], date: '2026-12-12T09:00:00Z', html: fx[2].html.split('1300000003').join('1300000002').split('Avengers: Doomsday').join('Wild Horse Nine').split('12/22/2026 22:15').join('12/16/2026 16:30') };
  const { ctx, events } = makeEnv([fx[1], cancelOld, rebook], '2026-12-12T12:00:00Z', [gmail]);
  ctx.CONFIG.REMOVE_GMAIL_EVENTS = true; ctx.CONFIG.RUNTIME_OVERRIDES['Wild Horse Nine'] = 118;
  ctx.syncAmc();
  console.log(ctx.__logs.join('\n'));
  const mine = events.filter(e => e.status !== 'cancelled' && e.eventType === 'default');
  assert.equal(mine.length, 1); assert.equal(mine[0].extendedProperties.private.amcOrder, '1300000009');
}
console.log('\nALL TESTS PASSED');
