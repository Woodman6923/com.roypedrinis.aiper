'use strict';

const AiperDriver = require('../../lib/AiperDriver');

class ScubaDriver extends AiperDriver {
  get flowPrefix() {
    return 'scuba';
  }

  matches(d) {
    return /^scuba/i.test(d.deviceModel || '') || String(d.deviceType) === '3';
  }
}

module.exports = ScubaDriver;
