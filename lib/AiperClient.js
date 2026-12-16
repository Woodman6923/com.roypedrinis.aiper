'use strict';

/*
 * Client cloud AIPER (non officiel).
 * Protocole repris de l'intégration Home Assistant kmich/ha-aiper (licence MIT) :
 *  - REST : corps chiffré AES-128-CBC (clé + IV aléatoires transmis chiffrés RSA dans l'en-tête encryptKey)
 *  - MQTT : AWS IoT sur WebSocket signé SigV4, identifiants temporaires via Cognito
 *  - messages MQTT : JSON brut ou XOR + Base64
 */

const crypto = require('crypto');
const { EventEmitter } = require('events');
const mqtt = require('mqtt');

const BASE_URL_EU = 'https://apieurope.aiper.com';
const RSA_PUBLIC_KEY_B64 =
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCIKoKPqwq1f60hm/2lpHDF/DT4J9YaptuTq78nsxdgnSBAvkIZ3E8d' +
  'qbEBT/VETjJ9Yr28QtHX13E8QGByYxLzYPldHNXChgOWfSemTEC3TxPvlaSuM9eFUuhqSeGbgoKG7JJNlgjvsPO2cH' +
  'EhPXJE4qWtKEZVOZBxEeCgAaLZxwIDAQAB';
const XOR_KEY = Buffer.from([0x12, 0x34, 0x56, 0x78]);
const X9_PREFIXES = ['X9', 'SE', 'SL'];
const SESSION_CONFLICT_CODE = '402';
const SESSION_CONFLICT_COOLDOWN_MS = 3 * 60 * 1000;
const REST_MIN_INTERVAL_MS = 800;
const AWS_CREDS_REFRESH_MS = 45 * 60 * 1000;

let RSA_KEY = null;
function rsaKey() {
  if (!RSA_KEY) {
    RSA_KEY = crypto.createPublicKey({ key: Buffer.from(RSA_PUBLIC_KEY_B64, 'base64'), format: 'der', type: 'spki' });
  }
  return RSA_KEY;
}

class AiperError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AiperError';
    this.code = code;
  }
}
class AiperAuthError extends AiperError {}
class AiperSessionConflict extends AiperError {}

// ---------------------------------------------------------------------------
// Utilitaires purs (exportés pour les tests)
// ---------------------------------------------------------------------------
function randomPrintable(len) {
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) out[i] = 40 + crypto.randomInt(0, 87);
  return out;
}

function nonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*()-_=+[]{}';
  let s = '';
  for (let i = 0; i < 4; i++) s += chars[crypto.randomInt(0, chars.length)];
  return s;
}

function zeroPad(buf) {
  const rem = buf.length % 16;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(16 - rem)]);
}

function crc16(str) {
  let crc = 0x9966;
  for (const byte of Buffer.from(str, 'utf8')) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc;
}

function decodeMqttPayload(buf) {
  const raw = Buffer.isBuffer(buf) ? buf.toString('utf8').trim() : String(buf).trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    /* pas du JSON brut */
  }
  try {
    const b = Buffer.from(raw, 'base64');
    const x = Buffer.alloc(b.length);
    for (let i = 0; i < b.length; i++) x[i] = b[i] ^ XOR_KEY[i % 4];
    return JSON.parse(x.toString('utf8'));
  } catch (e) {
    return null;
  }
}

/** Extrait la partie « reported » (Machine / NetStat / OpInfo) d'un message quelconque. */
function extractReported(data) {
  if (!data || typeof data !== 'object') return null;
  const looksReported = (o) => o && typeof o === 'object' && (o.Machine || o.NetStat || o.OpInfo);
  if (data.state && looksReported(data.state.reported)) return data.state.reported;
  if (data.current && data.current.state && looksReported(data.current.state.reported)) {
    return data.current.state.reported;
  }
  if (looksReported(data.state)) return data.state;
  if (looksReported(data)) return data;
  if (looksReported(data.data)) return data.data;
  if (typeof data.type === 'string' && data.data && typeof data.data === 'object' && !Array.isArray(data.data)) {
    if (['Machine', 'NetStat', 'OpInfo'].includes(data.type)) return { [data.type]: data.data };
  }
  return null;
}

/**
 * Normalise une trame d'arroseur : { type: 'cmd', data: {...} } ou { cmd: {...} }.
 * @returns {{cmd: string, body: object}|null}
 */
function parseCommandFrame(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (typeof data.type === 'string' && data.data && typeof data.data === 'object') {
    return { cmd: data.type.replace(/^up_/, ''), body: data.data };
  }
  const key = Object.keys(data).find((k) => !k.startsWith('_'));
  if (key && data[key] && typeof data[key] === 'object' && !Array.isArray(data[key])) {
    return { cmd: key.replace(/^up_/, ''), body: data[key] };
  }
  return null;
}

/** Horodatage le plus récent (en ms) trouvé dans metadata.reported. */
function latestTimestamp(data) {
  const meta =
    (data && data.metadata && data.metadata.reported) ||
    (data && data.current && data.current.metadata && data.current.metadata.reported);
  if (!meta) return null;
  let max = 0;
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (typeof o.timestamp === 'number') max = Math.max(max, o.timestamp);
    for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v);
  };
  walk(meta);
  return max ? max * 1000 : null;
}

// --- SigV4 pour l'URL WebSocket AWS IoT ---
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s, 'utf8').digest();

function presignIotUrl(endpoint, region, creds) {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const service = 'iotdevicegateway';
  const scope = `${date}/${region}/${service}/aws4_request`;
  const q = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${creds.AccessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-SignedHeaders': 'host',
  };
  const query = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join('&');
  const canonical = ['GET', '/mqtt', query, `host:${endpoint}\n`, 'host', sha256('')].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  let k = hmac('AWS4' + creds.SecretKey, date);
  k = hmac(k, region);
  k = hmac(k, service);
  k = hmac(k, 'aws4_request');
  const sig = crypto.createHmac('sha256', k).update(toSign, 'utf8').digest('hex');
  let url = `wss://${endpoint}/mqtt?${query}&X-Amz-Signature=${sig}`;
  if (creds.SessionToken) url += `&X-Amz-Security-Token=${enc(creds.SessionToken)}`;
  return url;
}

const IRRISENSE_PREFIXES = ['WR', 'WG', 'WC', 'WL'];

function isIrrisenseSn(sn) {
  return IRRISENSE_PREFIXES.some((p) => String(sn || '').toUpperCase().startsWith(p));
}

function topicsFor(sn) {
  const isX9 = X9_PREFIXES.some((p) => sn.toUpperCase().startsWith(p));
  const extra = isIrrisenseSn(sn) ? [`aiper/things/${sn}/WR/cloud/report`] : [];
  return [
    ...new Set([
      ...extra,
      isX9 ? `aiper/things/${sn}/app/report` : `aiper/things/${sn}/shadow/report`,
      `aiper/things/${sn}/upChan`,
      `$aws/things/${sn}/shadow/get/accepted`,
      `$aws/things/${sn}/shadow/update/accepted`,
      `$aws/things/${sn}/shadow/update/documents`,
      `aiper/things/${sn}/app/report`,
    ]),
  ];
}

function snFromTopic(topic) {
  const m = /^(?:aiper|\$aws)\/things\/([^/]+)\//.exec(topic);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------
class AiperClient extends EventEmitter {
  /**
   * @param {object} opts
   * @param {(…args) => void} opts.log
   * @param {(…args) => void} opts.error
   * @param {() => string} opts.timeZone  fuseau IANA (ex. Europe/Paris)
   */
  constructor({ log, error, timeZone }) {
    super();
    this.log = log || (() => {});
    this.error = error || (() => {});
    this.timeZone = timeZone || (() => 'Europe/Paris');
    this.email = null;
    this.password = null;
    this.baseUrl = BASE_URL_EU;
    this.token = '';
    this.refreshToken = '';
    this._restQueue = Promise.resolve();
    this._restNext = 0;
    this._conflictUntil = 0;
    this._loginPromise = null;
    this._mqtt = null;
    this._iot = null; // { endpoint, region, identityId, openIdToken }
    this._awsCreds = null;
    this._awsTimer = null;
    this._watched = new Set();
    this._ackWaiters = new Map();
    this._closing = false;
  }

  // ----- Compte / session -----
  setCredentials(email, password) {
    if (email !== this.email) {
      this.token = '';
      this.refreshToken = '';
      this.baseUrl = BASE_URL_EU;
    }
    this.email = email;
    this.password = password;
  }

  hasCredentials() {
    return Boolean(this.email && this.password);
  }

  restoreSession(s) {
    if (!s || typeof s !== 'object' || s.email !== this.email) return;
    this.token = s.token || '';
    this.refreshToken = s.refreshToken || '';
    if (s.baseUrl) this.baseUrl = s.baseUrl;
  }

  _emitSession() {
    this.emit('session', {
      email: this.email,
      token: this.token,
      refreshToken: this.refreshToken,
      baseUrl: this.baseUrl,
    });
  }

  static ok(p) {
    return ['0', '200'].includes(String(p && p.code)) || (p && p.successful === true);
  }

  static msg(p) {
    return String((p && (p.msg || p.message || p.mess)) || 'Unknown error');
  }

  // ----- REST -----
  _throttle() {
    const run = this._restQueue.then(async () => {
      const wait = this._restNext - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this._restNext = Date.now() + REST_MIN_INTERVAL_MS;
    });
    this._restQueue = run.catch(() => {});
    return run;
  }

  async _rawCall(pathname, body, token) {
    if (pathname !== '/login' && Date.now() < this._conflictUntil) {
      throw new AiperSessionConflict('Aiper account active in another session, waiting', SESSION_CONFLICT_CODE);
    }
    await this._throttle();

    const key = randomPrintable(16);
    const iv = randomPrintable(16);
    const keyHeader = crypto
      .publicEncrypt(
        { key: rsaKey(), padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(JSON.stringify({ key: key.toString('latin1'), iv: iv.toString('latin1') }), 'utf8'),
      )
      .toString('base64');

    const plain = zeroPad(Buffer.from(JSON.stringify({ ...body, nonce: nonce(), timestamp: Date.now() }), 'utf8'));
    const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
    cipher.setAutoPadding(false);
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);

    let res;
    let text;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        res = await fetch(this.baseUrl.replace(/\/$/, '') + pathname, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            version: '3.0.0',
            os: 'android',
            charset: 'UTF-8',
            'Accept-Language': 'en',
            zoneId: this.timeZone(),
            token: token || '',
            encryptKey: keyHeader,
          },
          body: JSON.stringify({ data: ct.toString('base64') }),
          signal: AbortSignal.timeout(30000),
        });
        text = await res.text();
        if ([429, 500, 502, 503, 504].includes(res.status) && attempt < 3) {
          await new Promise((r) => setTimeout(r, 1000 * attempt));
          continue;
        }
        break;
      } catch (err) {
        if (attempt >= 3) throw new AiperError(`Aiper cloud unreachable: ${err.message}`);
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    if (!res.ok) throw new AiperError(`HTTP ${res.status} on ${pathname}`, String(res.status));

    let decoded = text;
    try {
      JSON.parse(text);
    } catch (e) {
      const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
      d.setAutoPadding(false);
      decoded = Buffer.concat([d.update(Buffer.from(text, 'base64')), d.final()])
        .toString('utf8')
        .replace(/\u0000+$/, '');
    }
    const payload = JSON.parse(decoded);

    if (pathname !== '/login' && String(payload.code) === SESSION_CONFLICT_CODE) {
      this._conflictUntil = Date.now() + SESSION_CONFLICT_COOLDOWN_MS;
      throw new AiperSessionConflict(AiperClient.msg(payload), SESSION_CONFLICT_CODE);
    }
    return payload;
  }

  /** Appel authentifié, avec rafraîchissement du jeton puis reconnexion si besoin. */
  async call(pathname, body = {}) {
    if (!this.token) await this.login();
    let p = await this._rawCall(pathname, body, this.token);
    if (['401', '403'].includes(String(p.code))) {
      this.log(`[aiper] token rejected on ${pathname}, refreshing`);
      if (!(await this._refresh())) await this.login(true);
      p = await this._rawCall(pathname, body, this.token);
    }
    return p;
  }

  async _refresh() {
    try {
      const p = await this._rawCall('/users/token/refresh', {}, this.token);
      if (AiperClient.ok(p) && p.data && p.data.token) {
        this.token = p.data.token;
        if (p.data.refreshToken) this.refreshToken = p.data.refreshToken;
        this._emitSession();
        return true;
      }
    } catch (err) {
      if (err instanceof AiperSessionConflict) throw err;
    }
    return false;
  }

  async login(force = false) {
    if (!this.hasCredentials()) throw new AiperAuthError('No Aiper account configured');
    if (this.token && !force) return;
    if (this._loginPromise) return this._loginPromise;
    this._loginPromise = (async () => {
      this.log('[aiper] logging in');
      const p = await this._rawCall('/login', { email: this.email, password: this.password }, '');
      if (!AiperClient.ok(p)) throw new AiperAuthError(`Aiper login failed: ${AiperClient.msg(p)}`, String(p.code));
      const d = p.data || {};
      if (!d.token) throw new AiperError('Aiper login: no token in response');
      this.token = d.token;
      this.refreshToken = d.refreshToken || '';
      if (Array.isArray(d.domain) && d.domain[0]) this.baseUrl = String(d.domain[0]);
      this._emitSession();
    })();
    try {
      await this._loginPromise;
    } finally {
      this._loginPromise = null;
    }
  }

  /** Vérifie des identifiants sans toucher à la session courante. */
  static async testLogin(email, password, opts = {}) {
    const c = new AiperClient(opts);
    c.setCredentials(email, password);
    await c.login(true);
    return c;
  }

  async getDevices() {
    const p = await this.call('/equipment/getEquipment', {});
    if (!AiperClient.ok(p)) throw new AiperError(`Device list failed: ${AiperClient.msg(p)}`, String(p.code));
    let list = p.data || [];
    if (!Array.isArray(list)) list = list.list || list.equipments || [];
    return list.filter((d) => d && d.sn);
  }

  async getConsumables(sn) {
    const p = await this.call('/poolRobot/getConsumableList', { sn });
    return AiperClient.ok(p) && Array.isArray(p.data) ? p.data : [];
  }

  // ----- MQTT -----
  isMqttConnected() {
    return Boolean(this._mqtt && this._mqtt.connected);
  }

  async _fetchIot() {
    const p = await this.call('/users/getOpenIdToken', {});
    if (!AiperClient.ok(p)) throw new AiperError(`OpenID token failed: ${AiperClient.msg(p)}`, String(p.code));
    const d = p.data || {};
    let region = d.region;
    if (!region && d.iotEndpoint && d.iotEndpoint.includes('.iot.')) {
      region = d.iotEndpoint.split('.iot.')[1].split('.')[0];
    }
    if (!d.identityId || !d.token || !d.iotEndpoint) throw new AiperError('Incomplete AWS IoT data');
    this._iot = { endpoint: d.iotEndpoint, region: region || 'eu-central-1', identityId: d.identityId, openIdToken: d.token };
  }

  async _fetchAwsCreds(retry = true) {
    if (!this._iot) await this._fetchIot();
    const { region, identityId, openIdToken } = this._iot;
    const res = await fetch(`https://cognito-identity.${region}.amazonaws.com/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Target': 'AWSCognitoIdentityService.GetCredentialsForIdentity',
      },
      body: JSON.stringify({ IdentityId: identityId, Logins: { 'cognito-identity.amazonaws.com': openIdToken } }),
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    if (res.status >= 400 && res.status < 500 && retry) {
      this._iot = null; // jeton OpenID périmé : on le redemande une fois
      return this._fetchAwsCreds(false);
    }
    if (!res.ok) throw new AiperError(`Cognito HTTP ${res.status}`);
    const creds = JSON.parse(text).Credentials;
    if (!creds || !creds.AccessKeyId) throw new AiperError('Cognito: no credentials');
    this._awsCreds = creds;
  }

  async connectMqtt() {
    if (this._mqtt) return;
    this._closing = false;
    await this._fetchAwsCreds();
    const { endpoint, region, identityId } = this._iot;
    const client = mqtt.connect(presignIotUrl(endpoint, region, this._awsCreds), {
      clientId: identityId,
      protocolVersion: 4,
      clean: true,
      keepalive: 60,
      reconnectPeriod: 15000,
      connectTimeout: 20000,
      // Chaque (re)connexion est re-signée avec les identifiants AWS courants
      transformWsUrl: () => presignIotUrl(this._iot.endpoint, this._iot.region, this._awsCreds),
    });
    this._mqtt = client;

    client.on('connect', () => {
      this.log('[aiper] MQTT connected');
      this.emit('mqtt', true);
      for (const sn of this._watched) this._subscribe(sn).catch((e) => this.error('[aiper] subscribe', e.message));
    });
    client.on('close', () => this.emit('mqtt', false));
    client.on('error', (err) => this.error('[aiper] MQTT error', err && err.message));
    client.on('message', (topic, payload) => this._onMessage(topic, payload));

    // Identifiants AWS valables ~1 h : on les renouvelle régulièrement
    this._awsTimer = setInterval(() => {
      this._fetchAwsCreds().catch((e) => this.error('[aiper] AWS credentials refresh', e.message));
    }, AWS_CREDS_REFRESH_MS);
  }

  async disconnectMqtt() {
    this._closing = true;
    if (this._awsTimer) clearInterval(this._awsTimer);
    this._awsTimer = null;
    const c = this._mqtt;
    this._mqtt = null;
    if (c) await new Promise((r) => c.end(true, {}, () => r()));
  }

  async watch(sn) {
    this._watched.add(sn);
    if (this.isMqttConnected()) await this._subscribe(sn);
  }

  unwatch(sn) {
    this._watched.delete(sn);
    if (this.isMqttConnected()) this._mqtt.unsubscribe(topicsFor(sn), () => {});
  }

  async _subscribe(sn) {
    await this._mqtt.subscribeAsync(topicsFor(sn), { qos: 1 });
    await this.requestShadow(sn);
  }

  async requestShadow(sn) {
    if (!this.isMqttConnected()) return false;
    await this._mqtt.publishAsync(`$aws/things/${sn}/shadow/get`, '', { qos: 1 });
    return true;
  }

  _onMessage(topic, payload) {
    const sn = snFromTopic(topic);
    if (!sn) return;
    const data = decodeMqttPayload(payload);
    if (!data) return;

    // Accusé de réception d'une commande AT (upChan)
    if (data.type === 'Machine' && data.data && typeof data.data.ack === 'string') {
      const w = this._ackWaiters.get(sn);
      if (w) {
        this._ackWaiters.delete(sn);
        w(data.data.ack);
      }
    }
    if (isIrrisenseSn(sn)) {
      const frame = parseCommandFrame(data);
      if (frame) this.emit('frame', sn, frame.cmd, frame.body, topic);
    }
    const reported = extractReported(data);
    if (reported) this.emit('reported', sn, reported, latestTimestamp(data) || Date.now(), topic);
  }

  _timeZoneOffsetLabel() {
    try {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: this.timeZone(), timeZoneName: 'shortOffset' })
        .formatToParts(new Date())
        .find((p) => p.type === 'timeZoneName');
      const m = /GMT([+-]\d+)?/.exec((parts && parts.value) || '');
      const h = m && m[1] ? parseInt(m[1], 10) : 0;
      return `UTC${h >= 0 ? '+' : '-'}${Math.abs(h)}`;
    } catch (e) {
      return 'UTC+0';
    }
  }

  /**
   * Envoie une commande AT (ex. AT+MODE=1) sur downChan et attend l'accusé.
   * @returns {Promise<boolean|null>} true = +OK, false = +ERROR, null = pas de réponse
   */
  async sendAt(sn, cmd, timeoutMs = 6000) {
    if (!this.isMqttConnected()) throw new AiperError('Not connected to Aiper cloud (MQTT)');
    const data = { sn, timeZone: this._timeZoneOffsetLabel(), cmd };
    const dataJson = JSON.stringify(data);
    const message = JSON.stringify({ type: 'Machine', data, res: 0, chksum: crc16(dataJson) });

    const ack = new Promise((resolve) => {
      const t = setTimeout(() => {
        this._ackWaiters.delete(sn);
        resolve(null);
      }, timeoutMs);
      this._ackWaiters.set(sn, (a) => {
        clearTimeout(t);
        resolve(a);
      });
    });
    await this._mqtt.publishAsync(`aiper/things/${sn}/downChan`, message, { qos: 1 });
    const a = await ack;
    this.requestShadow(sn).catch(() => {});
    if (a === null) return null;
    if (/\+OK/i.test(a)) return true;
    if (/\+ERROR/i.test(a)) return false;
    return null;
  }

  /** Publie une commande d'arroseur sur downChan : {"<cmd>": {...}} */
  async publishCommand(sn, cmd, body = {}) {
    if (!this.isMqttConnected()) throw new AiperError('Not connected to Aiper cloud (MQTT)');
    const message = JSON.stringify({ [cmd]: body });
    await this._mqtt.publishAsync(`aiper/things/${sn}/downChan`, message, { qos: 1 });
  }

  /** Appel REST générique, retourne data (ou lève une erreur). */
  async callData(pathname, body = {}) {
    const p = await this.call(pathname, body);
    if (!AiperClient.ok(p)) throw new AiperError(`${pathname} failed: ${AiperClient.msg(p)}`, String(p.code));
    return p.data;
  }

  async destroy() {
    await this.disconnectMqtt().catch(() => {});
    this.removeAllListeners();
  }
}

module.exports = {
  AiperClient,
  AiperError,
  AiperAuthError,
  AiperSessionConflict,
  isIrrisenseSn,
  parseCommandFrame,
  _test: { crc16, decodeMqttPayload, extractReported, latestTimestamp, presignIotUrl, topicsFor, snFromTopic, zeroPad },
};
