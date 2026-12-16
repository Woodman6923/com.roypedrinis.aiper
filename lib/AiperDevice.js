'use strict';

const Homey = require('homey');

// Codes d'état observés (kmich/ha-aiper) — bits bas de Machine.status
const STATES = ['idle', 'cleaning', 'returning', 'charging', 'charged', 'error', 'sleeping'];

const WARNINGS = {
  1: { en: 'Stuck', fr: 'Bloqué', de: 'Festgefahren', nl: 'Vastgelopen' },
  2: { en: 'Lifted', fr: 'Soulevé', de: 'Angehoben', nl: 'Opgetild' },
  3: { en: 'Filter full', fr: 'Filtre plein', de: 'Filter voll', nl: 'Filter vol' },
  4: { en: 'Low battery', fr: 'Batterie faible', de: 'Akku schwach', nl: 'Batterij bijna leeg' },
  5: { en: 'Out of water', fr: 'Hors de l’eau', de: 'Außerhalb des Wassers', nl: 'Uit het water' },
};

const ONOFF_TITLE = { en: 'Cleaning', fr: 'Nettoyage', de: 'Reinigung', nl: 'Reiniging' };

class AiperDevice extends Homey.Device {
  /** Préfixe des cartes Flow de ce driver (scuba / surfer). */
  get flowPrefix() {
    return 'aiper';
  }

  get hasConsumables() {
    return false;
  }

  get isIrrigation() {
    return false;
  }

  get sn() {
    return this.getData().sn;
  }

  get lang() {
    const l = this.homey.i18n.getLanguage();
    return ['fr', 'de', 'nl'].includes(l) ? l : 'en';
  }

  async onInit() {
    this._prev = {};
    this._trigger = (id, tokens = {}) =>
      this.homey.flow
        .getDeviceTriggerCard(`${this.flowPrefix}_${id}`)
        .trigger(this, tokens)
        .catch((e) => this.error(`trigger ${id}`, e.message));
    await this.ensureCapabilities();
    if (this.hasCapability('onoff')) {
      this.registerCapabilityListener('onoff', (value) => this._onOnoff(value));
    }
    this.homey.app.registerDevice(this);
  }

  /** Capacités attendues par le driver (ajoutées / retirées lors des mises à jour). */
  get capabilityList() {
    return [];
  }

  async ensureCapabilities() {
    // alarm_battery retirée (doublon de measure_battery, demandé par la relecture Homey)
    if (this.hasCapability('alarm_battery') && !this.capabilityList.includes('alarm_battery')) {
      await this.removeCapability('alarm_battery').catch((e) => this.error('removeCapability', e.message));
    }
    for (const cap of this.capabilityList) {
      if (this.hasCapability(cap)) continue;
      await this.addCapability(cap).catch((e) => this.error('addCapability', cap, e.message));
      if (cap === 'onoff' && this.hasCapability('onoff')) {
        await this.setCapabilityOptions('onoff', { title: ONOFF_TITLE }).catch((e) => this.error('onoff options', e.message));
      }
    }
  }

  async onUninit() {
    this.homey.app.unregisterDevice(this);
  }

  async onDeleted() {
    this.homey.app.unregisterDevice(this);
  }

  async _set(cap, value) {
    if (!this.hasCapability(cap)) return;
    if (value === undefined || value === null || (typeof value === 'number' && Number.isNaN(value))) return;
    if (this.getCapabilityValue(cap) === value) return;
    await this.setCapabilityValue(cap, value).catch((e) => this.error('set', cap, e.message));
  }

  _fmtDate(ms) {
    try {
      return new Date(ms).toLocaleString(({ fr: 'fr-FR', de: 'de-DE', nl: 'nl-NL' })[this.lang] || 'en-GB', {
        timeZone: this.homey.clock.getTimezone(),
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch (e) {
      return new Date(ms).toISOString();
    }
  }

  async setCloudConnected() {
    /* réservé (indicateur futur) */
  }

  // ----- Mises à jour d'état -----

  /** Entrée de /equipment/getEquipment */
  async applyEquipment(eq) {
    if (typeof eq.battLevel === 'number') await this._battery(eq.battLevel);
    if (eq.online !== undefined) await this._online(Number(eq.online) === 1);
    if (typeof eq.wifiRssi === 'number' && eq.wifiRssi !== 0) await this._set('aiper_wifi_rssi', eq.wifiRssi);
    if (typeof eq.machineStatus === 'number') await this._status(eq.machineStatus);
    if (typeof eq.runTime === 'number') await this._set('aiper_runtime', eq.runTime);
    const fw = [eq.version, eq.subver].filter(Boolean).join(' / ');
    if (fw && this.getSetting('firmware') !== fw) await this.setSettings({ firmware: fw }).catch(() => {});
  }

  /** Partie « reported » du shadow AWS IoT ou d'un rapport MQTT */
  async applyReported(rep, ts) {
    const m = rep.Machine || {};
    const n = rep.NetStat || {};
    const o = rep.OpInfo || {};
    if (typeof m.cap === 'number') await this._battery(m.cap);
    if (typeof m.status === 'number') await this._status(m.status);
    if (typeof m.mode === 'number') await this._mode(m.mode);
    if (typeof m.run_time === 'number') await this._set('aiper_runtime', m.run_time);
    if (typeof m.in_water === 'number') await this._set('aiper_in_water', m.in_water === 1);
    const warn = typeof m.warn_code === 'number' && m.warn_code ? m.warn_code : m.warn;
    if (typeof warn === 'number') await this._warning(warn);
    if (typeof n.online === 'number') await this._online(n.online === 1);
    if (typeof o.wifi_rssi === 'number' && o.wifi_rssi !== 0) await this._set('aiper_wifi_rssi', o.wifi_rssi);
    await this.applyModelSpecific(m, rep);
    if (ts) await this._set('aiper_last_seen', this._fmtDate(ts));
  }

  async applyModelSpecific() {
    /* surchargé par les drivers */
  }

  async applyConsumables() {
    /* surchargé par les drivers */
  }

  async _battery(v) {
    const pct = Math.max(0, Math.min(100, Math.round(v)));
    await this._set('measure_battery', pct);
  }

  async _status(raw) {
    const code = raw & 0x7f;
    const state = STATES[code] || 'unknown';
    const prev = this._prev.state;
    this._prev.state = state;
    await this._set('aiper_state', state);
    await this._set('onoff', state === 'cleaning' || state === 'returning');
    if (prev === undefined || prev === state) return;

    const label = this.homey.__(`states.${state}`);
    await this._trigger('state_changed', { state: label });
    const running = (s) => s === 'cleaning' || s === 'returning';
    if (state === 'cleaning' && !running(prev)) await this._trigger('cleaning_started');
    if (running(prev) && !running(state)) await this._trigger('cleaning_finished');
  }

  async _mode() {
    /* surchargé par les drivers qui ont un mode */
  }

  async _online(online) {
    const prev = this._prev.online;
    this._prev.online = online;
    await this._set('aiper_online', online);
    if (prev === undefined || prev === online) return;
    await this._trigger(online ? 'went_online' : 'went_offline');
  }

  async _warning(code) {
    const prev = this._prev.warn;
    this._prev.warn = code;
    const active = code !== 0;
    const label = active
      ? (WARNINGS[code] && WARNINGS[code][this.lang]) || `${this.homey.__('warning_code')} ${code}`
      : this.homey.__('no_warning');
    await this._set('alarm_generic', active);
    await this._set('aiper_warning', label);
    if (active && prev !== code && prev !== undefined) await this._trigger('warning', { warning: label, code });
  }

  // ----- Commandes (expérimentales) -----
  _assertExperimental() {
    if (!this.getSetting('experimental')) throw new Error(this.homey.__('errors.experimental_disabled'));
  }

  async startCleaning() {
    this._assertExperimental();
    await this.homey.app.sendAt(this.sn, 'AT+MODE=1');
  }

  async stopCleaning() {
    this._assertExperimental();
    await this.homey.app.sendAt(this.sn, 'AT+MODE=0');
  }

  async _onOnoff(value) {
    try {
      if (value) await this.startCleaning();
      else await this.stopCleaning();
    } catch (err) {
      // Échec (hors ligne, commandes expérimentales désactivées…) : on remet l'état réel
      this.homey.setTimeout(() => {
        this.setCapabilityValue('onoff', this.isCleaning()).catch(() => {});
      }, 500);
      throw err;
    }
  }

  isCleaning() {
    const s = this.getCapabilityValue('aiper_state');
    return s === 'cleaning' || s === 'returning';
  }
}

module.exports = AiperDevice;
