'use strict';

const AiperDevice = require('../../lib/AiperDevice');

// Modes de nettoyage (identifiants protocole, à confirmer sur le S1 Pro)
const MODES = {
  1: { en: 'Smart', fr: 'Intelligent', de: 'Intelligent', nl: 'Slim' },
  2: { en: 'Floor', fr: 'Fond', de: 'Boden', nl: 'Bodem' },
  3: { en: 'Wall', fr: 'Parois', de: 'Wand', nl: 'Wand' },
  4: { en: 'Waterline', fr: 'Ligne d’eau', de: 'Wasserlinie', nl: 'Waterlijn' },
  5: { en: 'Scheduled', fr: 'Programmé', de: 'Geplant', nl: 'Gepland' },
};

class ScubaDevice extends AiperDevice {
  get flowPrefix() {
    return 'scuba';
  }

  get hasConsumables() {
    return true;
  }

  get capabilityList() {
    return [
      'aiper_state',
      'onoff',
      'measure_battery',
      'alarm_battery',
      'aiper_mode',
      'aiper_in_water',
      'alarm_generic',
      'aiper_warning',
      'aiper_runtime',
      'aiper_brush_life',
      'aiper_filter_life',
      'aiper_online',
      'aiper_wifi_rssi',
      'aiper_last_seen',
    ];
  }

  async _mode(id) {
    const m = MODES[id];
    await this._set('aiper_mode', m ? m[this.lang] : `${this.homey.__('mode')} ${id}`);
  }

  async applyConsumables(list) {
    for (const c of list) {
      const longest = Number(c.longestUseTime) || 0;
      const remain = Number(c.componentReplaceRemainHour);
      if (!longest || Number.isNaN(remain)) continue;
      const pct = Math.max(0, Math.min(100, Math.round((remain / longest) * 100)));
      const name = String(c.consumableModel || c.consumableName || '').toLowerCase();
      if (name.includes('brush') || c.consumableType === 1) await this._set('aiper_brush_life', pct);
      else if (name.includes('filter') || c.consumableType === 3) await this._set('aiper_filter_life', pct);
    }
  }

  async setCleaningMode(id) {
    this._assertExperimental();
    if (!MODES[id]) throw new Error(this.homey.__('errors.unknown_mode'));
    await this.homey.app.sendAt(this.sn, `AT+MODE=${id}`);
  }
}

module.exports = ScubaDevice;
