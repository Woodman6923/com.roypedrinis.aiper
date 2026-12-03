'use strict';

const AiperDevice = require('../../lib/AiperDevice');

class SurferDevice extends AiperDevice {
  get flowPrefix() {
    return 'surfer';
  }

  get capabilityList() {
    return [
      'aiper_state',
      'onoff',
      'measure_battery',
      'alarm_battery',
      'measure_temperature',
      'aiper_solar',
      'alarm_generic',
      'aiper_warning',
      'aiper_runtime',
      'aiper_online',
      'aiper_wifi_rssi',
      'aiper_last_seen',
    ];
  }

  async applyModelSpecific(m) {
    // Température de l'eau en dixièmes de degré (ex. 283 = 28,3 °C)
    if (typeof m.temp === 'number' && m.temp > -400 && m.temp < 800) {
      await this._set('measure_temperature', Math.round(m.temp) / 10);
    }
    if (typeof m.solar_status === 'number') await this._set('aiper_solar', m.solar_status !== 0);
  }
}

module.exports = SurferDevice;
