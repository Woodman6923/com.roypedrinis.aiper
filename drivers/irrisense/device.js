'use strict';

const AiperDevice = require('../../lib/AiperDevice');

// Trames qui portent l'état d'arrosage (status 0 = repos, 1/2 = arrosage)
const STATUS_FRAMES = ['realTimeProgress', 'realTimeProgressReport', 'realtimeStatus', 'setWorkMode', 'workInfoReport', 'workInfo'];

// Doses : profondeur d'eau (pouces côté appareil) pour les zones surface/ligne, minutes pour les zones point
const DOSES = {
  low: { inch: 0.1, min: 1 },
  medium: { inch: 0.25, min: 5 },
  high: { inch: 0.5, min: 10 },
};

class IrrisenseDevice extends AiperDevice {
  get flowPrefix() {
    return 'irrisense';
  }

  get isIrrigation() {
    return true;
  }

  get capabilityList() {
    return ['onoff', 'aiper_irr_zone', 'aiper_irr_progress', 'aiper_online', 'aiper_wifi_rssi', 'aiper_last_seen'];
  }

  async onInit() {
    this._watering = undefined;
    this._activeZone = null;
    await super.onInit();
    if (this.getCapabilityValue('aiper_irr_zone') == null) await this._set('aiper_irr_zone', this.homey.__('irrisense.no_zone'));
  }

  // L'état d'arrosage vient des trames MQTT, pas de machineStatus ni des alertes robot
  async _status() {}

  async _warning() {}

  // ----- Zones -----
  getZones() {
    return this.getStoreValue('zones') || [];
  }

  async setZones(zones) {
    if (Array.isArray(zones) && zones.length) await this.setStoreValue('zones', zones);
  }

  zoneName(id) {
    const z = this.getZones().find((x) => x.id === Number(id));
    return z ? z.name : `Zone ${id}`;
  }

  _defaultZone() {
    const zones = this.getZones();
    const last = this.getStoreValue('lastZone');
    if (last !== null && last !== undefined && zones.some((z) => z.id === last)) return last;
    return zones.length ? zones[0].id : null;
  }

  // ----- État -----
  async applyFrame(cmd, body) {
    if (!STATUS_FRAMES.includes(cmd) || !body) return;
    const status = Number(body.status);
    if (Number.isNaN(status)) return;
    const watering = status === 1 || status === 2;

    const zoneId = body.map_id ?? body.mapId ?? body.region_id ?? (body.map_info && body.map_info.id);
    if (watering && zoneId !== undefined && zoneId !== null) this._activeZone = Number(zoneId);
    const zone = this._activeZone !== null ? this.zoneName(this._activeZone) : this.homey.__('irrisense.unknown_zone');

    if (typeof body.progress === 'number') await this._set('aiper_irr_progress', Math.max(0, Math.min(100, Math.round(body.progress))));
    await this._set('onoff', watering);
    await this._set('aiper_irr_zone', watering ? zone : this.homey.__('irrisense.no_zone'));
    await this._set('aiper_last_seen', this._fmtDate(Date.now()));

    const prev = this._watering;
    this._watering = watering;
    if (prev === undefined || prev === watering) return;
    if (watering) {
      await this._trigger('watering_started', { zone });
    } else {
      await this._set('aiper_irr_progress', 0);
      await this._trigger('watering_finished', { zone });
      this._activeZone = null;
    }
  }

  isWatering() {
    return this.getCapabilityValue('onoff') === true;
  }

  // ----- Commandes (expérimentales) -----
  _assertReady() {
    this._assertExperimental();
    if (this.getCapabilityValue('aiper_online') === false) throw new Error(this.homey.__('errors.command_no_ack'));
  }

  async startZone(zoneId, doseId) {
    this._assertReady();
    const id = zoneId ?? this._defaultZone();
    if (id === null || id === undefined) throw new Error(this.homey.__('irrisense.no_zones'));
    const zone = this.getZones().find((z) => z.id === Number(id));
    const dose = DOSES[doseId] || DOSES[this.getSetting('default_dose')] || DOSES.medium;
    const body = { map_id: Number(id), status: 1, mode: 0 };
    if (zone && zone.type === 'point') body.point_time = dose.min;
    else body.waterYield = dose.inch;
    await this.homey.app.irrigationCommand(this.sn, 'setWorkMode', body);
    await this.setStoreValue('lastZone', Number(id));
    this._activeZone = Number(id);
  }

  async stopWatering() {
    this._assertReady();
    const id = this._activeZone ?? this._defaultZone();
    if (id === null || id === undefined) throw new Error(this.homey.__('irrisense.no_zones'));
    await this.homey.app.irrigationCommand(this.sn, 'setWorkMode', { mode: 0, map_id: Number(id), status: 0 });
  }

  async _onOnoff(value) {
    try {
      if (value) await this.startZone(null, null);
      else await this.stopWatering();
    } catch (err) {
      this.homey.setTimeout(() => {
        this.setCapabilityValue('onoff', this._watering === true).catch(() => {});
      }, 500);
      throw err;
    }
  }
}

IrrisenseDevice.DOSES = DOSES;
module.exports = IrrisenseDevice;
