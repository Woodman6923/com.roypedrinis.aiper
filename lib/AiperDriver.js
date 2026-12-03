'use strict';

const Homey = require('homey');

class AiperDriver extends Homey.Driver {
  /** Préfixe des cartes Flow de ce driver */
  get flowPrefix() {
    return 'aiper';
  }

  /** Retourne true si l'appareil cloud appartient à ce driver. */
  matches() {
    return false;
  }

  async onInit() {
    const p = this.flowPrefix;
    const card = (type, id) => {
      try {
        return this.homey.flow[type](`${p}_${id}`);
      } catch (e) {
        return null;
      }
    };

    const cond = (id, fn) => {
      const c = card('getConditionCard', id);
      if (c) c.registerRunListener(async ({ device }) => fn(device));
    };
    cond('is_cleaning', (d) => d.isCleaning());
    cond('is_online', (d) => d.getCapabilityValue('aiper_online') === true);
    cond('is_in_water', (d) => d.getCapabilityValue('aiper_in_water') === true);

    const act = (id, fn) => {
      const c = card('getActionCard', id);
      if (c) c.registerRunListener(async (args) => fn(args.device, args));
    };
    act('start_cleaning', (d) => d.startCleaning());
    act('stop_cleaning', (d) => d.stopCleaning());
    act('set_mode', (d, args) => d.setCleaningMode(Number(args.mode)));
    act('refresh', () => this.homey.app.poll(true));

    await this.onDriverInit();
  }

  async onDriverInit() {
    /* surchargé si besoin */
  }

  _deviceName(d, all) {
    const base = d.name || d.deviceModel || 'Aiper';
    const same = all.filter((x) => (x.name || x.deviceModel) === (d.name || d.deviceModel));
    return same.length > 1 ? `${base} ${same.indexOf(d) + 1}` : base;
  }

  async onPair(session) {
    session.setHandler('showView', async (viewId) => {
      if (viewId === 'login_credentials' && this.homey.app.hasAccount()) await session.showView('list_devices');
    });
    session.setHandler('login', async ({ username, password }) => {
      await this.homey.app.setAccount(username, password);
      return true;
    });
    session.setHandler('list_devices', async () => {
      const all = (await this.homey.app.listCloudDevices()).filter((d) => this.matches(d));
      return all.map((d) => ({
        name: this._deviceName(d, all),
        data: { sn: d.sn },
        store: { model: d.deviceModel || '' },
      }));
    });
  }

  async onRepair(session) {
    session.setHandler('login', async ({ username, password }) => {
      await this.homey.app.setAccount(username, password);
      return true;
    });
  }
}

module.exports = AiperDriver;
