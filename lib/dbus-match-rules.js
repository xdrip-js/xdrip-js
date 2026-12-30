/* eslint-disable no-underscore-dangle, no-param-reassign */
// This module patches dbus-next private match-rule methods on the bus.
const dbus = require('dbus-next');
const debug = require('debug')('bluetooth-manager');

const patched = new WeakSet();

// dbus-next 0.10 checks the match string instead of the rule table:
//   Object.prototype.hasOwnProperty.call(match, this._matchRules)
// That is always false, so every subscription sends AddMatch and
// RemoveMatch is never sent. BlueZ then hits max_match_rules_per_connection.
function repairMatchRuleAccounting(bus) {
  if (!bus || patched.has(bus)) {
    return;
  }
  patched.add(bus);

  bus._addMatch = function addMatch(match) {
    if (Object.prototype.hasOwnProperty.call(this._matchRules, match)) {
      this._matchRules[match] += 1;
      return Promise.resolve();
    }

    this._matchRules[match] = 1;
    const msg = new dbus.Message({
      path: '/org/freedesktop/DBus',
      destination: 'org.freedesktop.DBus',
      interface: 'org.freedesktop.DBus',
      member: 'AddMatch',
      signature: 's',
      body: [match],
    });
    return this.call(msg);
  };

  bus._removeMatch = function removeMatch(match) {
    if (!this._connection.stream.writable) {
      return Promise.resolve();
    }

    if (!Object.prototype.hasOwnProperty.call(this._matchRules, match)) {
      return Promise.resolve();
    }

    this._matchRules[match] -= 1;
    if (this._matchRules[match] > 0) {
      return Promise.resolve();
    }

    delete this._matchRules[match];
    const msg = new dbus.Message({
      path: '/org/freedesktop/DBus',
      destination: 'org.freedesktop.DBus',
      interface: 'org.freedesktop.DBus',
      member: 'RemoveMatch',
      signature: 's',
      body: [match],
    });
    return this.call(msg);
  };

  // dbus-next reports a failed AddMatch by emitting 'error' on the bus.
  // With no listener, Node treats that as an uncaught exception.
  bus.on('error', (err) => {
    debug(`D-Bus error: ${err.message}`);
  });
}

module.exports = { repairMatchRuleAccounting };
