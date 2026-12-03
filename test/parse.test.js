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
  const values = {}; const settings = { experimental: false }; const triggers = [];
  Object.assign(d, {
    homey: {
      i18n: { getLanguage: () => 'fr' },
      clock: { getTimezone: () => 'Europe/Paris' },
      __: (k) => k.split('.').reduce((o, p) => (o || {})[p], fr) || k,
      flow: { getDeviceTriggerCard: (id) => ({ trigger: async (dev, tokens) => triggers.push([id, tokens]) }) },
      app: { registerDevice() {}, sendAt: async (sn, cmd) => triggers.push(['sendAt', cmd]) },
    },
    getData: () => ({ sn: 'SN1' }),
    hasCapability: (c) => caps.includes(c),
    getCapabilityValue: (c) => values[c],
    setCapabilityValue: async (c, v) => { values[c] = v; },
    addCapability: async () => {},
    getSetting: (k) => settings[k],
    setSettings: async (s) => Object.assign(settings, s),
    error: (...a) => console.error(...a),
    log: () => {},
  });
  return { d, values, settings, triggers };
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
  assert.strictEqual(s.values.alarm_battery, true);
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

  console.log('\nTOUS LES TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
