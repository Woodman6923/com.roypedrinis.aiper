'use strict';

const AiperDriver = require('../../lib/AiperDriver');

class SurferDriver extends AiperDriver {
  get flowPrefix() {
    return 'surfer';
  }

  matches(d) {
    return /^surfer/i.test(d.deviceModel || '') || String(d.deviceType) === '1';
  }
}

module.exports = SurferDriver;
