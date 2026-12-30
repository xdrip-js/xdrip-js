const { expect } = require('chai');
const { repairMatchRuleAccounting } = require('../lib/dbus-match-rules');

function fakeBus() {
  const calls = [];
  return {
    calls,
    _matchRules: {},
    _connection: { stream: { writable: true } },
    call(msg) {
      calls.push(msg.member);
      return Promise.resolve();
    },
    on() {},
  };
}

describe('D-Bus match rule accounting', () => {
  it('sends AddMatch once and RemoveMatch only after the last listener', async () => {
    const bus = fakeBus();
    repairMatchRuleAccounting(bus);

    await bus._addMatch('rule-a');
    await bus._addMatch('rule-a');
    expect(bus.calls).to.deep.equal(['AddMatch']);
    expect(bus._matchRules['rule-a']).to.equal(2);

    await bus._removeMatch('rule-a');
    expect(bus.calls).to.deep.equal(['AddMatch']);
    expect(bus._matchRules['rule-a']).to.equal(1);

    await bus._removeMatch('rule-a');
    expect(bus.calls).to.deep.equal(['AddMatch', 'RemoveMatch']);
    expect(bus._matchRules['rule-a']).to.equal(undefined);
  });
});
