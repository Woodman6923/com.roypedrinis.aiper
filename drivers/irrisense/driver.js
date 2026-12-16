'use strict';

const AiperDriver = require('../../lib/AiperDriver');
const { isIrrisenseSn } = require('../../lib/AiperClient');

class IrrisenseDriver extends AiperDriver {
  get flowPrefix() {
    return 'irrisense';
  }

  matches(d) {
    return isIrrisenseSn(d.sn) || /irrisense/i.test(d.deviceModel || '');
  }

  async onDriverInit() {
    const f = this.homey.flow;

    f.getConditionCard('irrisense_is_watering').registerRunListener(async ({ device }) => device.isWatering());

    const start = f.getActionCard('irrisense_start_zone');
    start.registerRunListener(async ({ device, zone, dose }) => device.startZone(zone && zone.id, dose));
    start.registerArgumentAutocompleteListener('zone', async (query, { device }) => {
      let zones = device.getZones();
      if (!zones.length) {
        await this.homey.app.refreshZones(device).catch(() => {});
        zones = device.getZones();
      }
      const q = String(query || '').toLowerCase();
      return zones
        .filter((z) => z.name.toLowerCase().includes(q))
        .map((z) => ({ id: z.id, name: z.name, description: this.homey.__(`irrisense.type_${z.type}`) }));
    });

    f.getActionCard('irrisense_stop_watering').registerRunListener(async ({ device }) => device.stopWatering());
  }
}

module.exports = IrrisenseDriver;
