'use strict';

const AiperDriver = require('../../lib/AiperDriver');
const { isIrrisenseSn } = require('../../lib/AiperClient');

class ScubaDriver extends AiperDriver {
  get flowPrefix() {
    return 'scuba';
  }

  matches(d) {
    if (isIrrisenseSn(d.sn)) return false;
    return /^scuba/i.test(d.deviceModel || '') || String(d.deviceType) === '3';
  }
}

module.exports = ScubaDriver;
