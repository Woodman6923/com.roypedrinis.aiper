'use strict';

const AiperDriver = require('../../lib/AiperDriver');
const { isIrrisenseSn } = require('../../lib/AiperClient');

class SurferDriver extends AiperDriver {
  get flowPrefix() {
    return 'surfer';
  }

  matches(d) {
    if (isIrrisenseSn(d.sn)) return false;
    return /^surfer/i.test(d.deviceModel || '') || String(d.deviceType) === '1';
  }
}

module.exports = SurferDriver;
