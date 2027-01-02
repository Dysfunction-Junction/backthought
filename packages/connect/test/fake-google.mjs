// TEST ONLY: a small Google on 127.0.0.1 with made-up data: sign-in page, tokens, Calendar, Contacts and Gmail.
// A test server gets every request as `/<real host>/<real path>`.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const SCOPES = { calendar: 'https://www.googleapis.com/auth/calendar.readonly', contacts: 'https://www.googleapis.com/auth/contacts.readonly', mail: 'https://www.googleapis.com/auth/gmail.readonly' };
/** Addresses are built here, so that no file of the repository holds one. */
export const address = (name, domain = 'example.invalid') => `${name}${'@'}${domain}`;
/** A later change has a later time. */
const changedAt = seq => new Date(Date.UTC(2026, 0, 1) + seq * 1000).toISOString();
const base64 = text => Buffer.from(text, 'utf8').toString('base64url');

export class FakeGoogle {
  client = { id: 'made-up-client.example', secret: 'plumwordclientvalue' };
  user = { sub: '100000000000000000042', email: address('ada.plumword') };
  allowed = ['calendar', 'contacts', 'mail'];
  refreshTokens = new Set(['plumword-refresh-0']);
  accessTokens = new Set();
  rotate = false; // give a new refresh token each time
  pageSize = 2;
  shuffled = false;
  log = [];
  #faults = [];
  #codes = new Map();
  #seq = 1000;
  #tokens = 0;
  calendars = new Map();
  people = new Map();
  oldestMarker = 0; // markers before this one are too old
  mails = new Map();
  labels = [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'Label_7', name: 'Garden Club', type: 'user' }];
  history = [];
  oldestHistory = 0;

  async start() {
    this.server = createServer((request, response) => this.#receive(request, response));
    await new Promise(resolve => { this.server.listen(0, '127.0.0.1', resolve); });
    this.port = this.server.address().port;
    return this;
  }

  async stop() {
    this.server.closeAllConnections();
    await new Promise(resolve => { this.server.close(resolve); });
  }

  // --- Made-up data ---

  calendar(id, more = {}) {
    this.calendars.set(id, { entry: { accessRole: 'owner', id, kind: 'calendar#calendarListEntry', summary: id, ...more }, events: new Map() });
  }

  event(calendar, id, more = {}) {
    const seq = ++this.#seq;
    this.calendars.get(calendar).events.set(id, { seq, value: { kind: 'calendar#event', etag: `"${seq}"`, id, status: 'confirmed', summary: `Event ${id}`, start: { dateTime: '2026-05-04T10:00:00Z' }, end: { dateTime: '2026-05-04T11:00:00Z' }, updated: changedAt(seq), ...more } });
  }

  person(id, more = {}) {
    const seq = ++this.#seq;
    this.people.set(id, { seq, value: { resourceName: `people/${id}`, etag: `%${seq}`, metadata: { sources: [{ type: 'CONTACT', id, updateTime: changedAt(seq) }] }, names: [{ displayName: `Person ${id}` }], ...more } });
  }

  mail(id, { date = '2026-05-04T10:00:00Z', labelIds = ['INBOX'], raw, subject = `Mail ${id}`, text = 'made-up text' } = {}) {
    const seq = ++this.#seq;
    const bytes = raw ?? Buffer.from(`From: ${address('bo')}\r\nTo: ${this.user.email}\r\nMessage-ID: <${id}${'@'}mail.example.invalid>\r\nDate: ${new Date(date).toUTCString().replace('GMT', '+0000')}\r\nSubject: ${subject}\r\n\r\n${text}\r\n`);
    this.mails.set(id, { ms: Date.parse(date), labelIds, raw: bytes });
    this.history.push({ id: seq, messagesAdded: [{ message: { id, threadId: id, labelIds } }] });
  }

  /** Move a mail out of spam. */
  rescue(id) {
    this.mails.get(id).labelIds = ['INBOX'];
    this.history.push({ id: ++this.#seq, labelsRemoved: [{ message: { id, threadId: id }, labelIds: ['SPAM'] }] });
  }

  expireMarkers() {
    this.oldestMarker = this.oldestHistory = ++this.#seq;
  }

  /** Answer the next `times` requests whose `<host><path>` matches with something else. */
  fault(match, answer, times = 1) {
    this.#faults.push({ match, answer, times });
  }

  clearFaults() {
    this.#faults = [];
  }

  requests(match) {
    return this.log.filter(one => match.test(one.path));
  }

  /** What the person does in the browser. Returns the answer page's status, or undefined when nobody listens. */
  async approve(openAddress, { state, error } = {}) {
    const page = await fetch(openAddress, { redirect: 'manual' });
    if (page.status !== 302) return page.status;
    const back = new URL(page.headers.get('location'));
    if (state !== undefined) back.searchParams.set('state', state);
    if (error !== undefined) {
      back.searchParams.delete('code');
      back.searchParams.set('error', error);
    }
    this.lastAnswer = back.href;
    return (await fetch(back)).status;
  }

  /** Something that happens between two pages of the mailbox history. */
  betweenPages = undefined;
  #historyPages = [];

  // --- The server ---

  #receive(request, response) {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url, 'http://127.0.0.1');
      const query = url.searchParams;
      const call = { method: request.method, path: decodeURIComponent(url.pathname), query, headers: request.headers, form: new URLSearchParams(Buffer.concat(chunks).toString('utf8')) };
      this.log.push(call);
      this.onRequest?.(call.path);
      const send = (status, body, headers = {}) => {
        response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        response.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
      };
      const fault = this.#faults.find(one => one.times > 0 && one.match.test(call.path));
      if (fault !== undefined) {
        fault.times--;
        const { answer } = fault;
        if (answer === 'slow') return response.writeHead(200).write('{');
        if (answer?.drip !== undefined) { // a byte each 50 ms, then the real end
          const bytes = Buffer.from(JSON.stringify(answer.drip));
          response.writeHead(200);
          let at = 0;
          const step = Math.ceil(bytes.length / 20);
          const next = () => {
            if (response.destroyed) return;
            response.write(bytes.subarray(at, at += step));
            if (at >= bytes.length) response.end();
            else setTimeout(next, 50);
          };
          return next();
        }
        if (answer === 'cut') {
          response.writeHead(200, { 'Content-Length': '1000' });
          response.write('{"items":[');
          return setTimeout(() => response.destroy(), 20);
        }
        if (answer === 'huge') {
          response.writeHead(200);
          const more = () => { while (!response.destroyed && response.write(Buffer.alloc(1024 * 1024, 0x20))); };
          response.on('drain', more);
          return more();
        }
        return send(answer.status ?? 200, answer.body ?? {}, answer.headers);
      }
      try {
        this.#answer(call, send);
      } catch (error) {
        send(500, { error: { code: 500, message: String(error) } });
      }
    });
  }

  #answer(call, send) {
    const { path, query, form, headers } = call;
    if (path === '/accounts.google.com/o/oauth2/v2/auth') {
      const code = `plumword-code-${++this.#tokens}`;
      this.#codes.set(code, { challenge: query.get('code_challenge'), redirect: query.get('redirect_uri') });
      const back = new URL(query.get('redirect_uri'));
      back.search = new URLSearchParams({ state: query.get('state'), code, scope: 'x' }).toString();
      return send(302, '', { Location: back.href });
    }
    if (path === '/oauth2.googleapis.com/token') return this.#token(form, send);
    if (path === '/oauth2.googleapis.com/revoke') return this.refreshTokens.delete(form.get('token')) ? send(200, {}) : send(400, { error: 'invalid_token' });
    if (!this.accessTokens.has((headers.authorization ?? '').replace(/^Bearer /u, ''))) return send(401, { error: { code: 401, status: 'UNAUTHENTICATED', message: 'plumword text of an error' } });

    const page = (all, name, last) => {
      const start = Number(query.get('pageToken') ?? 0);
      const end = start + this.pageSize;
      send(200, { [name]: all.slice(start, end), ...(end < all.length ? { nextPageToken: String(end) } : last) });
    };
    const since = query.get('syncToken') === null ? undefined : Number(query.get('syncToken').replace(/^marker-/u, ''));
    const tooOld = since !== undefined && since < this.oldestMarker;
    const changed = all => [...all.values()].filter(one => since === undefined || one.seq > since).map(one => one.value);

    if (path === '/www.googleapis.com/calendar/v3/users/me/calendarList') return page([...this.calendars.values()].map(one => one.entry).filter(entry => !entry.hidden || query.get('showHidden') === 'true'), 'items', { nextSyncToken: 'unused' });
    const events = /^\/www\.googleapis\.com\/calendar\/v3\/calendars\/(.+)\/events$/u.exec(path);
    if (events) {
      const calendar = this.calendars.get(events[1]);
      if (calendar === undefined) return send(404, { error: { code: 404, errors: [{ reason: 'notFound' }] } });
      if (tooOld) return send(410, { error: { code: 410, errors: [{ reason: 'fullSyncRequired' }] } });
      const all = changed(calendar.events).filter(event => since !== undefined || event?.status !== 'cancelled');
      return page(all, 'items', { nextSyncToken: `marker-${this.#seq}` });
    }
    if (path === '/people.googleapis.com/v1/people/me/connections') {
      if (tooOld) return send(400, { error: { code: 400, status: 'FAILED_PRECONDITION', details: [{ reason: 'EXPIRED_SYNC_TOKEN' }] } });
      return page(changed(this.people), 'connections', { nextSyncToken: `marker-${this.#seq}` });
    }
    const gmail = /^\/gmail\.googleapis\.com\/gmail\/v1\/users\/me\/(.+)$/u.exec(path)?.[1];
    if (gmail === 'profile') return send(200, { emailAddress: this.user.email, historyId: String(this.#seq) });
    if (gmail === 'labels') return send(200, { labels: this.labels });
    if (gmail === 'history') {
      const start = Number(query.get('startHistoryId'));
      if (start < this.oldestHistory) return send(404, { error: { code: 404, errors: [{ reason: 'notFound' }] } });
      const first = Number(query.get('pageToken') ?? 0);
      if (first > 0) {
        this.betweenPages?.();
        this.betweenPages = undefined;
      }
      const found = first > 0 ? this.#historyPages : this.history.filter(one => one.id > start && Object.keys(one).some(name => query.getAll('historyTypes').some(type => name === (type === 'messageAdded' ? 'messagesAdded' : 'labelsRemoved'))));
      this.#historyPages = found;
      return send(200, { ...(found.length > 0 ? { history: found.slice(first, first + this.pageSize).map(one => ({ ...one, id: String(one.id) })) } : {}), historyId: String(this.#seq), ...(first + this.pageSize < found.length ? { nextPageToken: String(first + this.pageSize) } : {}) });
    }
    if (gmail === 'messages') {
      const q = query.get('q');
      const [after, before] = ['after', 'before'].map(name => new RegExp(`\\b${name}:(\\d+)`, 'u').exec(q)?.[1]);
      const found = [...this.mails].filter(([, mail]) => !mail.labelIds.some(label => label === 'SPAM' || label === 'TRASH')
        && (after === undefined || mail.ms / 1000 > Number(after)) && (before === undefined || mail.ms / 1000 < Number(before)));
      found.sort((a, b) => (this.shuffled ? (createHash('md5').update(a[0]).digest('hex') < createHash('md5').update(b[0]).digest('hex') ? -1 : 1) : b[1].ms - a[1].ms));
      const ids = found.map(([id]) => ({ id, threadId: id }));
      const first = Number(query.get('pageToken') ?? 0);
      const size = Math.min(this.pageSize * 50, Number(query.get('maxResults')));
      return send(200, { ...(ids.length > 0 ? { messages: ids.slice(first, first + size) } : {}), resultSizeEstimate: ids.length, ...(first + size < ids.length ? { nextPageToken: String(first + size) } : {}) });
    }
    const message = gmail?.startsWith('messages/') ? gmail.slice(9) : undefined;
    const mail = this.mails.get(message);
    if (mail === undefined) return send(404, { error: { code: 404, errors: [{ reason: 'notFound' }] } });
    return send(200, { id: message, threadId: message, labelIds: mail.labelIds, snippet: 'a "raw": "trap"', sizeEstimate: mail.raw.length, raw: mail.raw.toString('base64url'), historyId: '5', internalDate: String(mail.ms) });
  }

  #token(form, send) {
    if (form.get('client_id') !== this.client.id || form.get('client_secret') !== this.client.secret) return send(401, { error: 'invalid_client' });
    let refresh;
    if (form.get('grant_type') === 'authorization_code') {
      const code = this.#codes.get(form.get('code'));
      this.#codes.delete(form.get('code'));
      if (code === undefined || code.redirect !== form.get('redirect_uri') || createHash('sha256').update(form.get('code_verifier')).digest('base64url') !== code.challenge) return send(400, { error: 'invalid_grant' });
      refresh = `plumword-refresh-${++this.#tokens}`;
    } else {
      if (!this.refreshTokens.has(form.get('refresh_token'))) return send(400, { error: 'invalid_grant', error_description: 'plumword: Token has been expired or revoked.' });
      if (this.rotate) {
        this.refreshTokens.delete(form.get('refresh_token'));
        refresh = `plumword-refresh-${++this.#tokens}`;
      }
    }
    if (refresh !== undefined) this.refreshTokens.add(refresh);
    const access = `plumword-access-${++this.#tokens}`;
    this.accessTokens.add(access);
    const claims = { iss: 'https://accounts.google.com', aud: this.client.id, sub: this.user.sub, email: this.user.email };
    send(200, { access_token: access, expires_in: 3599, token_type: 'Bearer', scope: ['openid', ...this.allowed.map(name => SCOPES[name])].join(' '), id_token: `${base64('{}')}.${base64(JSON.stringify(claims))}.x`, ...(refresh !== undefined ? { refresh_token: refresh } : {}) });
  }
}
