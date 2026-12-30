const { expect } = require('chai');
const dbus = require('dbus-next');
const { createBluetooth } = require('node-ble');
const xml2js = require('xml2js');
const { repairMatchRuleAccounting } = require('../lib/dbus-match-rules');

const INTROSPECTION_XML = `<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"
"http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">
<node>
  <interface name="org.freedesktop.DBus.Introspectable">
    <method name="Introspect">
      <arg name="xml_data" type="s" direction="out"/>
    </method>
  </interface>
  <interface name="org.bluez.Adapter1">
    <method name="StartDiscovery"/>
    <property name="Powered" type="b" access="readwrite"/>
  </interface>
  <node name="hci0"/>
</node>`;

describe('dbus-next and node-ble load', () => {
  it('loads dbus-next and exposes MessageBus match-rule internals', () => {
    expect(dbus.systemBus).to.be.a('function');
    expect(dbus.sessionBus).to.be.a('function');
    expect(dbus.Message).to.be.a('function');
    const bus = {
      _matchRules: {},
      _connection: { stream: { writable: true } },
      call() { return Promise.resolve(); },
      on() {},
    };
    repairMatchRuleAccounting(bus);
    expect(bus._addMatch).to.be.a('function');
    expect(bus._removeMatch).to.be.a('function');
  });

  it('loads node-ble', () => {
    expect(createBluetooth).to.be.a('function');
  });

  it('parses D-Bus introspection XML with the installed xml2js', (done) => {
    const parser = new xml2js.Parser();
    parser.parseString(INTROSPECTION_XML, (err, data) => {
      expect(err).to.equal(null);
      expect(data.node.interface).to.be.an('array');
      expect(data.node.interface[1].$.name).to.equal('org.bluez.Adapter1');
      expect(data.node.node[0].$.name).to.equal('hci0');
      done();
    });
  });

  it('uses xml2js 0.5 or newer', () => {
    const version = require('xml2js/package.json').version;
    const [major, minor] = version.split('.').map(Number);
    expect(major > 0 || minor >= 5).to.equal(true);
  });
});
