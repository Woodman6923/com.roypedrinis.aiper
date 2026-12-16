'use strict';

const Homey = require('homey');
const { AiperClient, AiperSessionConflict, AiperAuthError } = require('./lib/AiperClient');
const { loadZones } = require('./lib/irrisenseZones');

const POLL_MS = 5 * 60 * 1000; // liste des appareils + état « shadow »
const CONSUMABLES_MS = 6 * 60 * 60 * 1000; // usure brosse / filtre, zones d'arrosage

class AiperApp extends Homey.App {
  async onInit() {
    this.devicesBySn = new Map();
    this._lastConsumables = 0;
    this._polling = false;

    this.client = new AiperClient({
      log: (...a) => this.log(...a),
      error: (...a) => this.error(...a),
      timeZone: () => this.homey.clock.getTimezone() || 'Europe/Paris',
    });
    this.client.on('session', (s) => this.homey.settings.set('session', s));
    this.client.on('reported', (sn, reported, ts) => {
      const dev = this.devicesBySn.get(sn);
      if (dev) dev.applyReported(reported, ts).catch((e) => this.error('[aiper] applyReported', e.message));
    });
    this.client.on('frame', (sn, cmd, body) => {
      const dev = this.devicesBySn.get(sn);
      if (dev && dev.applyFrame) dev.applyFrame(cmd, body).catch((e) => this.error('[aiper] applyFrame', e.message));
    });
    this.client.on('mqtt', (up) => {
      for (const dev of this.devicesBySn.values()) dev.setCloudConnected(up).catch(() => {});
    });

    const account = this.homey.settings.get('account');
    if (account && account.email) {
      this.client.setCredentials(account.email, account.password);
      this.client.restoreSession(this.homey.settings.get('session'));
    }

    this._timer = this.homey.setInterval(() => this.poll(), POLL_MS);
    this.log('AIPER app started');
  }

  async onUninit() {
    if (this._timer) this.homey.clearInterval(this._timer);
    if (this.client) await this.client.destroy();
  }

  // ----- Compte -----
  hasAccount() {
    return this.client.hasCredentials();
  }

  /** Vérifie les identifiants puis les enregistre comme compte de l'app. */
  async setAccount(email, password) {
    const e = String(email || '').trim();
    if (!e || !password) throw new Error(this.homey.__('errors.credentials_missing'));
    const changed = e !== this.client.email;
    if (changed) await this.client.disconnectMqtt().catch(() => {});
    this.client.setCredentials(e, password);
    try {
      await this.client.login(true);
    } catch (err) {
      throw new Error(err instanceof AiperAuthError ? this.homey.__('errors.login_failed') : err.message);
    }
    this.homey.settings.set('account', { email: e, password });
    this.poll();
  }

  async listCloudDevices() {
    return this.client.getDevices();
  }

  // ----- Appareils Homey -----
  registerDevice(device) {
    this.devicesBySn.set(device.sn, device);
    this.client.watch(device.sn).catch((e) => this.error('[aiper] watch', e.message));
    // Petit délai pour regrouper l'initialisation de plusieurs appareils
    if (this._kick) this.homey.clearTimeout(this._kick);
    this._kick = this.homey.setTimeout(() => this.poll(), 3000);
  }

  unregisterDevice(device) {
    if (this.devicesBySn.get(device.sn) !== device) return;
    this.devicesBySn.delete(device.sn);
    this.client.unwatch(device.sn);
    if (this.devicesBySn.size === 0) this.client.disconnectMqtt().catch(() => {});
  }

  async poll(force = false) {
    if (this._polling || this.devicesBySn.size === 0) return;
    if (!this.hasAccount()) {
      for (const d of this.devicesBySn.values()) d.setUnavailable(this.homey.__('errors.no_account')).catch(() => {});
      return;
    }
    this._polling = true;
    try {
      const list = await this.client.getDevices();
      const bySn = new Map(list.map((d) => [d.sn, d]));
      for (const [sn, dev] of this.devicesBySn) {
        const eq = bySn.get(sn);
        if (eq) {
          await dev.setAvailable().catch(() => {});
          await dev.applyEquipment(eq).catch((e) => this.error('[aiper] applyEquipment', e.message));
        } else {
          await dev.setUnavailable(this.homey.__('errors.device_not_in_account')).catch(() => {});
        }
      }

      if (!this.client.isMqttConnected()) {
        await this.client.connectMqtt().catch((e) => this.error('[aiper] MQTT connect', e.message));
      } else {
        for (const sn of this.devicesBySn.keys()) await this.client.requestShadow(sn).catch(() => {});
      }
      // Arroseurs : demande l'état d'arrosage courant
      if (this.client.isMqttConnected()) {
        for (const [sn, dev] of this.devicesBySn) {
          if (dev.isIrrigation) await this.client.publishCommand(sn, 'workInfo', {}).catch(() => {});
        }
      }

      if (force || Date.now() - this._lastConsumables > CONSUMABLES_MS) {
        this._lastConsumables = Date.now();
        for (const [sn, dev] of this.devicesBySn) {
          if (dev.isIrrigation) {
            await this.refreshZones(dev).catch((e) => this.error('[aiper] zones', e.message));
            continue;
          }
          if (!dev.hasConsumables) continue;
          const cons = await this.client.getConsumables(sn).catch(() => null);
          if (cons) await dev.applyConsumables(cons).catch((e) => this.error('[aiper] consumables', e.message));
        }
      }
    } catch (err) {
      if (err instanceof AiperSessionConflict) {
        this.log('[aiper] account in use in another session, retry later');
      } else if (err instanceof AiperAuthError) {
        for (const d of this.devicesBySn.values()) d.setUnavailable(this.homey.__('errors.login_failed')).catch(() => {});
      } else {
        this.error('[aiper] poll', err.message);
      }
    } finally {
      this._polling = false;
    }
  }

  async refreshZones(dev) {
    const zones = await loadZones(this.client, dev.sn);
    await dev.setZones(zones);
    return zones;
  }

  async irrigationCommand(sn, cmd, body) {
    if (!this.client.isMqttConnected()) await this.client.connectMqtt();
    await this.client.publishCommand(sn, cmd, body);
    // L'arroseur ne renvoie pas d'accusé : on redemande son état peu après
    this.homey.setTimeout(() => this.client.publishCommand(sn, 'workInfo', {}).catch(() => {}), 4000);
  }

  async sendAt(sn, cmd) {
    if (!this.client.isMqttConnected()) await this.client.connectMqtt();
    const r = await this.client.sendAt(sn, cmd);
    if (r === false) throw new Error(this.homey.__('errors.command_rejected'));
    if (r === null) throw new Error(this.homey.__('errors.command_no_ack'));
    return true;
  }
}

module.exports = AiperApp;
