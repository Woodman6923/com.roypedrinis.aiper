'use strict';
// Test hors Homey : modules « homey » et « mqtt » simulés.
const Module = require('module');
const assert = require('assert');
const origResolve = Module._resolveFilename;
const fakes = {
  homey: { App: class {}, Driver: class {}, Device: class {} },
  mqtt: { connect: () => { throw new Error('no mqtt in test'); } },
};
Module._resolveFilename = function (req, ...a) { return fakes[req] ? req : origResolve.call(this, req, ...a); };
for (const k of Object.keys(fakes)) require.cache[k] = { id: k, filename: k, loaded: true, exports: fakes[k] };

const { _test } = require('../lib/AiperClient');
const fr = require('../locales/fr.json');

// CRC16 : valeur de référence calculée avec l'algorithme Python d'origine
assert.strictEqual(_test.crc16('{"sn":"X","timeZone":"UTC+1","cmd":"AT+MODE=1"}'), 24418);

// XOR + Base64
const xor = (s) => { const b = Buffer.from(s); const k = [0x12, 0x34, 0x56, 0x78]; return Buffer.from(b.map((v, i) => v ^ k[i % 4])).toString('base64'); };
assert.deepStrictEqual(_test.decodeMqttPayload(Buffer.from(xor('{"a":1}') + '\n')), { a: 1 });
assert.strictEqual(_test.snFromTopic('$aws/things/ABC123/shadow/get/accepted'), 'ABC123');
assert.strictEqual(_test.snFromTopic('aiper/things/ABC123/upChan'), 'ABC123');

// Shadows réels (capture du 2026-12-02, anonymisés)
const scubaShadow = { state: { reported: { NetStat: { online: 0, ble: 1 }, Machine: { status: 0, mode: 2, cap: 8, warn: 0, run_time: 0, in_water: 0, warn_code: 0 }, OpInfo: { wifi_rssi: -64 } } }, metadata: { reported: { Machine: { status: { timestamp: 1764085889 } }, NetStat: { online: { timestamp: 1764085913 } } } } };
const surferShadow = { state: { reported: { NetStat: { online: 0 }, Machine: { status: 5, mode: 0, cap: 19, warn: 0, run_time: 441, warn_code: 0, temp: 283, solar_status: 0 }, OpInfo: { wifi_rssi: -73 } } }, metadata: { reported: { NetStat: { online: { timestamp: 1787877165 } } } } };
assert.ok(_test.extractReported(scubaShadow).Machine);
assert.strictEqual(_test.latestTimestamp(scubaShadow), 1764085913000);
assert.strictEqual(_test.extractReported({ current: { state: { reported: { Machine: { cap: 50 } } } } }).Machine.cap, 50);
assert.strictEqual(_test.extractReported({ type: 'Machine', data: { status: 1 } }).Machine.status, 1);
assert.strictEqual(_test.extractReported({ type: 'Machine', data: { ack: '+OK' } }).Machine.ack, '+OK');
assert.strictEqual(_test.extractReported({ foo: 1 }), null);

// Appareils simulés
function mkDevice(Cls, caps) {
  const d = new Cls();
  const values = {}; const settings = { experimental: false }; const triggers = []; const listeners = {}; const options = {};
  const present = new Set(caps); const store = {};
  Object.assign(d, {
    homey: {
      i18n: { getLanguage: () => 'fr' },
      clock: { getTimezone: () => 'Europe/Paris' },
      __: (k) => k.split('.').reduce((o, p) => (o || {})[p], fr) || k,
      flow: { getDeviceTriggerCard: (id) => ({ trigger: async (dev, tokens) => triggers.push([id, tokens]) }) },
      app: {
        registerDevice() {},
        sendAt: async (sn, cmd) => { if (d._offline) throw new Error('offline'); triggers.push(['sendAt', cmd]); },
        irrigationCommand: async (sn, cmd, body) => triggers.push(['irr', cmd, body]),
      },
      setTimeout: (fn) => { fn(); return 0; },
    },
    getData: () => ({ sn: 'SN1' }),
    hasCapability: (c) => present.has(c),
    getCapabilityValue: (c) => values[c],
    setCapabilityValue: async (c, v) => { values[c] = v; },
    addCapability: async (c) => { present.add(c); },
    removeCapability: async (c) => { present.delete(c); },
    getStoreValue: (k) => (k in store ? store[k] : null),
    setStoreValue: async (k, v) => { store[k] = v; },
    setCapabilityOptions: async (c, o) => { options[c] = o; },
    registerCapabilityListener: (c, fn) => { listeners[c] = fn; },
    getSetting: (k) => settings[k],
    setSettings: async (s) => Object.assign(settings, s),
    error: (...a) => console.error(...a),
    log: () => {},
  });
  return { d, values, settings, triggers, listeners, options, present, store };
}

(async () => {
  const Scuba = require('../drivers/scuba/device');
  const Surfer = require('../drivers/surfer/device');
  const scubaCaps = require('../drivers/scuba/driver.compose.json').capabilities;
  const surferCaps = require('../drivers/surfer/driver.compose.json').capabilities;

  const s = mkDevice(Scuba, scubaCaps);
  await s.d.onInit();
  await s.d.applyEquipment({ battLevel: 8, machineStatus: 0, online: 0, wifiRssi: -64, runTime: 0, version: 'V1.1.2', subver: 'V1.2.2.4,V1.0.3.6' });
  await s.d.applyReported(_test.extractReported(scubaShadow), _test.latestTimestamp(scubaShadow));
  await s.d.applyConsumables([{ consumableModel: 'Roller Brush', consumableType: 1, componentReplaceRemainHour: 8737, longestUseTime: '8760' }, { consumableModel: 'Filter', consumableType: 3, componentReplaceRemainHour: 4380, longestUseTime: '8760' }]);
  console.log('Scuba :', s.values, s.settings);
  assert.strictEqual(s.values.aiper_state, 'idle');
  assert.strictEqual(s.values.aiper_mode, 'Fond');
  assert.strictEqual(s.values.measure_battery, 8);
  assert.ok(!s.present.has('alarm_battery'), 'plus de alarm_battery');
  assert.strictEqual(s.values.aiper_in_water, false);
  assert.strictEqual(s.values.aiper_brush_life, 100);
  assert.strictEqual(s.values.aiper_filter_life, 50);
  assert.strictEqual(s.triggers.length, 0, 'aucun déclencheur à l’initialisation');

  // Cycle simulé : nettoyage puis fin, alerte, retour en ligne
  await s.d.applyReported({ Machine: { status: 1, in_water: 1 }, NetStat: { online: 1 } });
  await s.d.applyReported({ Machine: { status: 1, warn_code: 1 } });
  await s.d.applyReported({ Machine: { status: 3, warn_code: 0 } });
  console.log('Déclencheurs :', s.triggers);
  const ids = s.triggers.map((t) => t[0]);
  for (const id of ['scuba_state_changed', 'scuba_cleaning_started', 'scuba_went_online', 'scuba_warning', 'scuba_cleaning_finished']) assert.ok(ids.includes(id), id);

  await assert.rejects(() => s.d.startCleaning(), /experimental|expérimentales/);
  s.settings.experimental = true;
  await s.d.setCleaningMode(2);
  assert.deepStrictEqual(s.triggers.at(-1), ['sendAt', 'AT+MODE=2']);

  const f = mkDevice(Surfer, surferCaps);
  await f.d.onInit();
  await f.d.applyReported(_test.extractReported(surferShadow), _test.latestTimestamp(surferShadow));
  console.log('Surfer :', f.values);
  assert.strictEqual(f.values.measure_temperature, 28.3);
  assert.strictEqual(f.values.aiper_state, 'error');
  assert.strictEqual(f.values.aiper_solar, false);
  assert.strictEqual(f.values.measure_battery, 19);

  // --- Capacité onoff ---
  assert.strictEqual(s.values.onoff, false, 'onoff false au repos / en charge');
  await s.d.applyReported({ Machine: { status: 1 } });
  assert.strictEqual(s.values.onoff, true, 'onoff true en nettoyage');
  await s.d.applyReported({ Machine: { status: 2 } });
  assert.strictEqual(s.values.onoff, true, 'onoff true pendant le retour');
  await s.d.applyEquipment({ machineStatus: 3 });
  assert.strictEqual(s.values.onoff, false, 'onoff mis à jour au rafraîchissement REST');
  // écriture : true -> AT+MODE=1, false -> AT+MODE=0
  await s.listeners.onoff(true);
  assert.deepStrictEqual(s.triggers.at(-1), ['sendAt', 'AT+MODE=1']);
  await s.listeners.onoff(false);
  assert.deepStrictEqual(s.triggers.at(-1), ['sendAt', 'AT+MODE=0']);
  // échec (hors ligne) : erreur remontée et valeur réelle rétablie
  s.d._offline = true; s.values.onoff = true;
  await assert.rejects(() => s.listeners.onoff(true), /offline/);
  assert.strictEqual(s.values.onoff, false, 'valeur rétablie après échec');
  s.d._offline = false;
  // commandes expérimentales désactivées : refus + valeur rétablie
  s.settings.experimental = false; s.values.onoff = true;
  await assert.rejects(() => s.listeners.onoff(true), /expérimentales/);
  assert.strictEqual(s.values.onoff, false);
  assert.ok(f.listeners.onoff, 'écouteur onoff sur le Surfer');

  // Migration : appareil appairé avant la 1.1.0 (sans onoff)
  const old = mkDevice(Scuba, scubaCaps.filter((c) => c !== 'onoff'));
  await old.d.onInit();
  assert.ok(old.present.has('onoff'), 'onoff ajouté à l’appareil existant');
  assert.deepStrictEqual(old.options.onoff.title, { en: 'Cleaning', fr: 'Nettoyage', de: 'Reinigung', nl: 'Reiniging' });
  assert.ok(old.listeners.onoff, 'écouteur enregistré après migration');

  // --- Retour relecteur : alarm_battery retirée des appareils existants ---
  const legacy = mkDevice(Surfer, [...surferCaps, 'alarm_battery']);
  await legacy.d.onInit();
  assert.ok(!legacy.present.has('alarm_battery'), 'alarm_battery supprimée à la migration');
  await legacy.d.applyReported({ Machine: { cap: 5 } });
  assert.strictEqual(legacy.values.alarm_battery, undefined);

  // --- IrriSense 2 ---
  const { isIrrisenseSn, parseCommandFrame } = require('../lib/AiperClient');
  const { findRegions, findMapUrls, isAllowedUrl } = require('../lib/irrisenseZones');
  assert.ok(isIrrisenseSn('WR12345') && isIrrisenseSn('wg9') && !isIrrisenseSn('6X503'));
  assert.deepStrictEqual(parseCommandFrame({ realTimeProgress: { status: 1, map_id: 7, progress: 40 } }), { cmd: 'realTimeProgress', body: { status: 1, map_id: 7, progress: 40 } });
  assert.deepStrictEqual(parseCommandFrame({ type: 'up_workInfo', data: { status: 0 } }), { cmd: 'workInfo', body: { status: 0 } });
  assert.deepStrictEqual(findRegions({ map: { regions: [{ id: 7, name: 'Pelouse', type: 0 }, { id: 9, name: 'Haie', type: 2 }] } }),
    [{ id: 7, name: 'Pelouse', type: 'area' }, { id: 9, name: 'Haie', type: 'point' }]);
  assert.deepStrictEqual(findMapUrls({ data: [{ mapUrl: 'https://x.s3.amazonaws.com/m.json' }, { url: 'https://evil.example.com/m.json' }] }), ['https://x.s3.amazonaws.com/m.json']);
  assert.ok(!isAllowedUrl('http://a.aiper.com/x'));

  // Les drivers robots ignorent les arroseurs (même deviceType possible)
  const ScubaDriver = require('../drivers/scuba/driver');
  const SurferDriver = require('../drivers/surfer/driver');
  const IrrDriver = require('../drivers/irrisense/driver');
  const wr = { sn: 'WR0001', deviceModel: 'IrriSense_2', deviceType: '1' };
  assert.ok(!new ScubaDriver().matches(wr) && !new SurferDriver().matches(wr) && new IrrDriver().matches(wr));

  const Irr = require('../drivers/irrisense/device');
  const irrCaps = require('../drivers/irrisense/driver.compose.json').capabilities;
  const ir = mkDevice(Irr, irrCaps);
  ir.d.getData = () => ({ sn: 'WR0001' });
  await ir.d.onInit();
  assert.strictEqual(ir.values.aiper_irr_zone, 'Aucune');
  await ir.d.setZones([{ id: 7, name: 'Pelouse', type: 'area' }, { id: 9, name: 'Haie', type: 'point' }]);
  // REST : machineStatus ne doit pas toucher à l'état d'arrosage
  await ir.d.applyEquipment({ machineStatus: 1, online: 1, wifiRssi: -60 });
  assert.strictEqual(ir.values.onoff, undefined);
  assert.strictEqual(ir.values.aiper_online, true);
  // Trames
  await ir.d.applyFrame('workInfo', { status: 0 });
  await ir.d.applyFrame('realTimeProgress', { status: 1, map_id: 7, progress: 40 });
  assert.strictEqual(ir.values.onoff, true);
  assert.strictEqual(ir.values.aiper_irr_zone, 'Pelouse');
  assert.strictEqual(ir.values.aiper_irr_progress, 40);
  await ir.d.applyFrame('workInfoReport', { status: 0 });
  assert.strictEqual(ir.values.onoff, false);
  assert.strictEqual(ir.values.aiper_irr_zone, 'Aucune');
  const irIds = ir.triggers.map((t) => t[0]);
  assert.ok(irIds.includes('irrisense_watering_started') && irIds.includes('irrisense_watering_finished'));
  assert.deepStrictEqual(ir.triggers.find((t) => t[0] === 'irrisense_watering_started')[1], { zone: 'Pelouse' });
  // Commandes
  await assert.rejects(() => ir.d.startZone(7, 'low'), /expérimentales/);
  ir.settings.experimental = true;
  await ir.d.startZone(7, 'low');
  assert.deepStrictEqual(ir.triggers.at(-1), ['irr', 'setWorkMode', { map_id: 7, status: 1, mode: 0, waterYield: 0.1 }]);
  await ir.d.startZone(9, 'high');
  assert.deepStrictEqual(ir.triggers.at(-1), ['irr', 'setWorkMode', { map_id: 9, status: 1, mode: 0, point_time: 10 }]);
  await ir.d.stopWatering();
  assert.deepStrictEqual(ir.triggers.at(-1), ['irr', 'setWorkMode', { mode: 0, map_id: 9, status: 0 }]);
  // Interrupteur : dernière zone + dose par défaut (medium)
  ir.settings.default_dose = 'medium';
  await ir.listeners.onoff(true);
  assert.deepStrictEqual(ir.triggers.at(-1), ['irr', 'setWorkMode', { map_id: 9, status: 1, mode: 0, point_time: 5 }]);
  // Hors ligne : refus + valeur rétablie
  await ir.d._online(false); ir.values.onoff = true;
  await assert.rejects(() => ir.listeners.onoff(true));
  assert.strictEqual(ir.values.onoff, false);

  console.log('\nTOUS LES TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
