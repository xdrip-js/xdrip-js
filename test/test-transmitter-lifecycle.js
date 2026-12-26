const { expect } = require('chai');

const Plugin = require('../lib/keks_plugin/plugin');
const { makeG7Transmitter, Transmitter } = require('./helpers/g7-transmitter');

async function waitFor(predicate, attempts = 20) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  throw new Error('timed out waiting for condition');
}

describe('Transmitter lifecycle', () => {
  let fake;

  afterEach(async () => {
    if (fake?.transmitter && !fake.transmitter.shutDown) {
      await fake.transmitter.shutdown();
    }
    fake = null;
    Plugin.instance = null;
  });

  it('auto-starts scanning by default so the one-shot flow still works', async () => {
    fake = makeG7Transmitter();
    await waitFor(() => fake.transmitter.manager.initializeCalls === 1);
    expect(fake.transmitter.autoStart).to.equal(true);
    expect(fake.transmitter.started).to.equal(true);
    expect(fake.transmitter.manager.unpairCalls).to.equal(1);
  });

  it('does not scan until start() when autoStart is false', async () => {
    fake = makeG7Transmitter({ options: { autoStart: false } });
    expect(fake.transmitter.manager.initializeCalls).to.equal(0);
    expect(fake.transmitter.started).to.equal(false);

    await fake.transmitter.start();

    expect(fake.transmitter.manager.initializeCalls).to.equal(1);
    expect(fake.transmitter.started).to.equal(true);
  });

  it('ignores a second start() on the same object', async () => {
    fake = makeG7Transmitter({ options: { autoStart: false } });
    await fake.transmitter.start();
    await fake.transmitter.start();
    expect(fake.transmitter.manager.initializeCalls).to.equal(1);
  });

  it('leaves disconnect for the caller to shut down', async function cycleEnd() {
    this.timeout(5000);
    fake = makeG7Transmitter({ options: { autoStart: false } });
    const tx = fake.transmitter;
    await tx.start();

    let disconnected = false;
    tx.on('disconnect', () => { disconnected = true; });
    await tx.didDisconnect();

    expect(disconnected).to.equal(true);
    expect(tx.shutDown).to.equal(false);
    expect(tx.manager.shutdownCalls).to.equal(0);

    await tx.start();
    expect(tx.manager.initializeCalls).to.equal(1);

    await tx.shutdown();
    expect(tx.shutDown).to.equal(true);
    expect(tx.manager.shutdownCalls).to.equal(1);
  });

  it('shutdown() prevents another start()', async () => {
    const transmitter = new Transmitter('1234', undefined, null, null, { autoStart: false });
    fake = { transmitter, restore: () => {} };
    await transmitter.shutdown();
    await transmitter.start();
    expect(transmitter.shutDown).to.equal(true);
    expect(transmitter.manager.shutdownCalls).to.equal(1);
    expect(transmitter.manager.initializeCalls).to.equal(0);
  });
});
