const { createBluetooth } = require('node-ble');
const dbus = require('dbus-next');
const debug = require('debug')('bluetooth-manager');
const bluetoothAgent = require('./bluetooth-agent');
const { repairMatchRuleAccounting } = require('./dbus-match-rules');
const SerialOperationQueue = require('./serial-operation-queue');
const withTimeout = require('./with-timeout');
const UUID = require('./bluetooth-services');

const UUIDToName = Object.fromEntries(
  Object.entries(UUID.CGMServiceCharacteristic).map(([name, uuid]) => [uuid, name]),
);

// node-ble BusHelper.removeListeners() unsubscribes PropertiesChanged.
function releaseBusHelper(helper) {
  if (!helper || typeof helper.removeListeners !== 'function') {
    return;
  }
  try {
    helper.removeListeners();
  } catch (err) {
    debug(`Error releasing D-Bus listeners: ${err.message}`);
  }
}

// node-ble Device helpers subscribe to PropertiesChanged on the device path
// the first time a property is read. getDevice() returns a new object every
// call, and dropping the object does not drop that subscription.

module.exports = class BluetoothManager {
  constructor(delegate, deviceAddr = null) {
    this.characteristicsMap = new Map();
    this.deviceHelpers = new Set();
    this.delegate = delegate;
    // most of a G7 advertising burst (~26 s): at the edge of range many
    // adverts are lost and a 10 s attempt timed out (RSSI -94 seen live)
    this.CONNECT_TIMEOUT_MS = 25000;
    this.device = null;
    this.deviceAddr = deviceAddr;
    this.connectSuccess = false;
    this.connectsAttempted = 0;
    this.lastDiscoveredAddress = null;
    this.lastDiscoveredTime = 0;
    this.isConnecting = false;
    this.connectStartTime = null;
    this.btQueue = new SerialOperationQueue('BTOps', 50);
    this.seenDevices = new Set();

    this.bus = dbus.systemBus();
    repairMatchRuleAccounting(this.bus);

    // node-ble session. It opens a second D-Bus connection, and that is the
    // connection that subscribes to characteristic PropertiesChanged.
    const { bluetooth, destroy } = createBluetooth();
    this.bluetooth = bluetooth;
    repairMatchRuleAccounting(this.bluetooth.dbus);
    this.destroyBluetooth = destroy;
    this.adapter = null;
    this.shutDown = false;
    this.agentCleanup = null;
  }

  async getAdapter() {
    if (!this.adapter) {
      this.adapter = await this.bluetooth.defaultAdapter();
    }
    return this.adapter;
  }

  async startDeviceDiscovery() {
    debug('Starting discovery...');
    this.keepScanning = true;

    this.startDiscovery();

    this.startDevicePolling(2500);
  }

  async initializeBluetooth() {
    debug('Initializing Bluetooth...');

    if (this.shutDown) {
      throw new Error('Bluetooth manager is shut down');
    }

    try {
      // 1. register an agent that can respond to pairing requests
      const { cleanup } = await bluetoothAgent.registerBluetoothAgent(this);
      this.agentCleanup = cleanup;

      // 2. clear seen devices
      this.seenDevices.clear();

      // 3. Make sure the adapter is powered on
      await this.ensureAdapterPowered();

      this.startDeviceDiscovery();

      debug('Bluetooth initialization complete');
      return true;
    } catch (err) {
      debug(`Bluetooth initialization failed: ${err.message}`);
      throw err;
    }
  }

  startDevicePolling(intervalMs = 2500) {
    this.stopDevicePolling();

    this.devicePoller = setInterval(async () => {
      await this.checkForDevices();
    }, intervalMs);
  }

  async shutdown() {
    debug('Shutting down Bluetooth...');
    this.shutDown = true;
    this.keepScanning = false;
    this.stopDevicePolling();

    try {
      await this.stopDiscovery();
    } catch (err) {
      debug(`Error stopping discovery: ${err.message}`);
    }

    this.releaseGattListeners();
    if (this.device) {
      try {
        await this.device.disconnect();
      } catch (err) {
        debug(`Error disconnecting device during shutdown: ${err.message}`);
      }
    }
    this.releaseTrackedDeviceHelpers();
    if (this.deviceHelpers) {
      this.deviceHelpers.clear();
    }
    this.device = null;

    if (this.agentCleanup) {
      try {
        await this.agentCleanup();
      } catch (err) {
        debug(`Error cleaning up Bluetooth agent: ${err.message}`);
      }
      this.agentCleanup = null;
    } else {
      debug('No agent cleanup function available.');
    }

    if (this.destroyBluetooth) {
      this.destroyBluetooth();
      this.destroyBluetooth = null;
    }

    if (this.bus) {
      try {
        this.bus.disconnect();
      } catch (err) {
        debug(`Error disconnecting bus: ${err.message}`);
      }
      this.bus = null;
    }

    debug('Bluetooth shutdown complete');
  }

  stopDevicePolling() {
    if (this.devicePoller) {
      clearInterval(this.devicePoller);
      this.devicePoller = null;
    }
    this.pollingInProgress = false;
    debug('Device polling stopped');
  }

  async ensureAdapterPowered(adapterName = null) {
    const envAdapter = process.env.NOBLE_HCI_DEVICE_ID
      ? `hci${process.env.NOBLE_HCI_DEVICE_ID}`
      : null;

    const hci = envAdapter || adapterName || 'hci0';
    const adapterPath = `/org/bluez/${hci}`;

    try {
      const obj = await this.bus.getProxyObject('org.bluez', adapterPath);
      const props = obj.getInterface('org.freedesktop.DBus.Properties');

      const poweredVariant = await props.Get('org.bluez.Adapter1', 'Powered');
      const isPowered = poweredVariant.value;

      if (!isPowered) {
        debug(`Adapter ${hci} is powered off. Turning it on...`);
        await props.Set(
          'org.bluez.Adapter1',
          'Powered',
          new dbus.Variant('b', true),
        );

        // Give BlueZ a moment to bring the adapter up
        await new Promise((resolve) => {
          setTimeout(resolve, 1200);
        });
        debug(`Adapter ${hci} powered on`);
      } else {
        debug(`Adapter ${hci} is already powered on`);
      }

      return true;
    } catch (err) {
      debug(`Failed to power on adapter ${hci}: ${err.message}`);
      throw err;
    }
  }

  async startDiscovery() {
    const adapter = await this.getAdapter();
    try {
      if (!(await adapter.isDiscovering())) {
        await adapter.startDiscovery();
        debug('Discovery started');
      }
    } catch (err) {
      debug(`startDiscovery error: ${err.message}`);
    }
  }

  async stopDiscovery() {
    try {
      const adapter = await this.getAdapter();
      if (await adapter.isDiscovering()) {
        await adapter.stopDiscovery();
      }
    } catch (err) {
      debug(`stopDiscovery error: ${err.message}`);
    }
  }

  // Polling-based discovery to replace noble 'discover' event
  // Call this periodically or on demand (similar spirit to the old btScanInterval hack)
  async checkForDevices() {
    if (this.checkingDevices) {
      debug('checkForDevices already running');
      return;
    }

    this.checkingDevices = true;

    try {
      const adapter = await this.getAdapter();

      const addresses = await adapter.devices();

      // Only process devices we haven't seen yet in this discovery session
      const newAddresses = addresses.filter((addr) => !this.seenDevices.has(addr));

      if (newAddresses.length === 0) {
        return;
      }

      /* eslint-disable no-await-in-loop -- Authentication is a sequential state machine */
      for (let i = 0; i < newAddresses.length; i += 1) {
        const addr = newAddresses[i];

        try {
          const device = await adapter.getDevice(addr);
          this.rememberDeviceHelper(device);

          try {
            // didDiscoverDevice will return true if it wants to poll the device again
            if (!await this.didDiscoverDevice(device)) {
              this.seenDevices.add(addr);
            }
          } finally {
            // getDevice() builds a new proxy every call. Drop it unless this is
            // the connection we are keeping, or its PropertiesChanged listener
            // stays on the bus for the life of the process.
            if (device !== this.device) {
              this.releaseDeviceHelper(device);
            }
          }
        } catch (err) {
          debug(`Error processing device ${addr}: ${err.message}`);
        }
      }
      /* eslint-enable no-await-in-loop -- Authentication is a sequential state machine */
    } catch (err) {
      debug(`checkForDevices error: ${err.message}`);
    } finally {
      this.checkingDevices = false;
    }
  }

  async discoverServicesAndWait(timeout = 10000) {
    return this.btQueue.enqueue({
      operationName: 'discoverServicesAndWait',
      onStart: this.addDisconnectAbortHandler('discoverServicesAndWait'),
      executor: ({ addCleanup }) => withTimeout(async () => {
        if (!this.device) throw new Error('No device');

        const gatt = await this.device.gatt();
        const service = await gatt.getPrimaryService(UUID.TransmitterService.CGMService);

        return service;
      }, timeout, 'Timeout waiting for discover services', addCleanup),
    });
  }

  async discoverCharacteristicsAndWait(service, timeout = 10000) {
    return this.btQueue.enqueue({
      operationName: 'discoverCharacteristicsAndWait',
      onStart: this.addDisconnectAbortHandler('discoverCharacteristicsAndWait'),
      executor: ({ addCleanup }) => withTimeout(async () => {
        const undiscoveredUUIDs = new Set(
          Object.values(UUID.CGMServiceCharacteristic),
        );

        const charUuids = await service.characteristics();

        await Promise.all(charUuids.map(async (uuid) => {
          try {
            const char = await service.getCharacteristic(uuid);
            this.characteristicsMap.set(uuid, char);
            undiscoveredUUIDs.delete(uuid);
          } catch (err) {
            debug(`Failed to get characteristic ${uuid}: ${err.message}`);
          }
        }));

        return undiscoveredUUIDs;
      }, timeout, 'Timeout waiting for discover characteristics', addCleanup),
    });
  }

  async waitForDevice(device, address, intervalMs = 1500, timeoutMs = 3600000) {
    const start = Date.now();
    const adapter = this.getAdapter();
    let workingDevice = device;
    let receivedRSSI = false;
    let rssi = null;

    /* eslint-disable no-await-in-loop */
    while (!receivedRSSI) {
      try {
        if (!workingDevice) {
          workingDevice = await adapter.getDevice(address);
          this.rememberDeviceHelper(workingDevice);
        }

        rssi = await workingDevice.getRSSI().catch(() => null);

        if (typeof rssi === 'number') {
          receivedRSSI = true;
        }
      } catch (err) {
        // Proxy went bad – force a fresh one next iteration
        if (workingDevice && workingDevice !== device) {
          this.releaseDeviceHelper(workingDevice);
        }
        workingDevice = null;
      }

      if (Date.now() - start >= timeoutMs) {
        throw new Error(`waitForDevice timed out after ${timeoutMs}ms`);
      }

      await new Promise((resolve) => {
        setTimeout(resolve, intervalMs);
      });
    }
    /* eslint-enable no-await-in-loop */

    // The caller keeps using the original device object. Any replacement
    // created while waiting for RSSI is only a temporary proxy.
    if (workingDevice && workingDevice !== device) {
      this.releaseDeviceHelper(workingDevice);
    }

    return rssi;
  }

  // Replacement for noble 'discover' handler
  async didDiscoverDevice(device) {
    const addr = (await device.getAddress()).toUpperCase();
    const name = await device.getName().catch(() => 'Unknown');
    let rssi = await device.getRSSI().catch(() => null);

    if (name === 'Unknown') {
      return false;
    }

    debug(`Found device: ${name} | RSSI: ${rssi} | addr=${addr}`);

    if (this.lastDiscoveredAddress === addr
      && Date.now() - this.lastDiscoveredTime < 3000) {
      // skip it this time only: returning false would add it to seenDevices
      // and ignore it for the rest of the session (e.g. a G7 that refused one
      // attempt would then be missed in its next window)
      debug(`→ Ignoring duplicate discovery for ${addr} (will check again)`);
      return true;
    }

    this.lastDiscoveredAddress = addr;
    this.lastDiscoveredTime = Date.now();

    if (!this.delegate.shouldConnect(name, addr, rssi)) {
      debug('→ shouldConnect() returned false - skipping');
      return false;
    }

    // if the device is paired, we need to wait for
    // it to start advertising
    if (typeof rssi !== 'number') {
      debug('→ shouldConnect() returned true but no RSSI - waiting for RSSI');
      this.stopDevicePolling();
      rssi = await this.waitForDevice(device, addr);
    }

    let isConnected = await device.isConnected().catch(() => false);
    if (isConnected) {
      debug('→ Skipping: already connected');
      return false;
    }

    if (this.isConnecting) {
      debug('→ Already attempting connection - skipping');
      return true;
    }

    this.isConnecting = true;
    this.device = device;
    this.deviceAddr = addr;
    this.connectSuccess = false;

    try {
      this.connectsAttempted += 1;
      this.connectStartTime = Date.now();
      let cancelled = false;
      let connectTimer;

      debug(`Attempting to connect to ${name} (RSSI ${rssi})...`);

      // Attach disconnect listener
      device.once('disconnect', () => this.handleDisconnect());

      const connectPromise = device.connect().then(
        async () => {
          if (cancelled) {
            // connect won the race but we already decided to cancel
            await device.disconnect().catch(() => {});
            throw new Error('Connect completed after cancel');
          }
        },
      );

      // Stop scanning before attempting to connect. On a Pi Zero, connect
      // will be rejected if the adapter is in discovery mode.
      this.stopDevicePolling();
      await this.stopDiscovery();

      const timeoutPromise = new Promise((_, reject) => {
        connectTimer = setTimeout(
          async () => {
            cancelled = true;

            try {
              await device.disconnect(); // abort the in-progress Connect
            } catch (e) {
              // ignore – device may not be fully registered yet
            }
            reject(new Error(`Connect timeout after ${this.CONNECT_TIMEOUT_MS}ms`));
          },
          this.CONNECT_TIMEOUT_MS,
        );
      });

      try {
        await Promise.race([connectPromise, timeoutPromise]);
      } finally {
        clearTimeout(connectTimer);
      }

      await this.didDeviceConnect();
    } catch (err) {
      debug(`→ ERROR: ${err.message || err}`);

      isConnected = await device.isConnected().catch(() => false);
      // also check isConnecting to make sure that we have not proceeding
      // into didDeviceConnect from the attempt that timed out because
      // it could have proceeded while awaiting in the line above
      if (isConnected && this.isConnecting) {
        await this.didDeviceConnect();
      }

      this.isConnecting = false;
      this.device = null;
      // isConnected() above re-subscribes if Disconnect already removed the
      // listener. Drop it here; the discovery caller also releases devices
      // it is not keeping.
      this.releaseDeviceHelper(device);

      // Delegate sets keepScanning based on whether it wants us to keep scanning
      if (this.keepScanning && this.connectsAttempted < 10) {
        setTimeout(
          () => {
            this.startDeviceDiscovery();
            this.startDevicePolling();
          },
          5000,
        );
      } else {
        this.delegate.didDisconnect();
      }
    }

    return true;
  }

  async didDeviceConnect() {
    this.connectSuccess = true;
    this.isConnecting = false;

    debug(`→ SUCCESS: Connected after ${Date.now() - this.connectStartTime}ms`);

    // Discover GATT. node-ble subscribes every characteristic, including
    // services we do not use, and nothing else drops those subscriptions.
    this.releaseGattListeners();
    const gatt = await this.device.gatt();
    this.gattServer = gatt;
    // GattServer waits for ServicesResolved on the device path. Discovery is
    // finished, so that subscription can go. The Device helper stays so the
    // disconnect signal still arrives.
    releaseBusHelper(gatt.helper);

    // Log every service BlueZ found
    const services = await gatt.services();
    debug('Available services:', services);

    const service = await gatt.getPrimaryService(UUID.TransmitterService.CGMService);

    const undiscovered = await this.discoverCharacteristicsAndWait(service);

    if (undiscovered.size === 0) {
      this.delegate.isReady(this.deviceAddr);
    } else if (this.delegate.g7Transmitter
      && undiscovered.size === 1
      && undiscovered.has(UUID.CGMServiceCharacteristic.Communication)) {
      this.delegate.isReady(this.deviceAddr);
    } else {
      const remaining = [...undiscovered].map((uuid) => ({
        name: UUIDToName[uuid] || 'Unknown',
        uuid,
      }));
      debug(`Remaining: ${remaining.map((r) => `${r.name}(${r.uuid})`).join(', ')}`);
    }
  }

  handleDisconnect() {
    debug(`Device disconnected - keepScanning = ${this.keepScanning}`);
    const { device } = this;
    this.device = null;
    this.isConnecting = false;
    // checkForDevices may be stuck, so allow another to start since we disconnected
    this.checkingDevices = false;
    this.releaseGattListeners();
    // Remote disconnects do not go through Device.disconnect(), which is the
    // only node-ble path that removes the device PropertiesChanged listener.
    this.rememberDeviceHelper(device);
    this.releaseTrackedDeviceHelpers();

    if (!this.keepScanning) {
      this.delegate.didDisconnect?.();
    } else {
      setTimeout(() => this.startDeviceDiscovery(), 500);
    }
  }

  addDisconnectAbortHandler(operationName) {
    return ({ addCleanup, reject }) => {
      const disconnectHandler = () => {
        reject(new Error(`Peripheral disconnected during ${operationName}`));
      };
      if (this.device) {
        this.device.once('disconnect', disconnectHandler);
        addCleanup(() => {
          this.device?.removeListener('disconnect', disconnectHandler);
        });
      }
    };
  }

  // === Read / Write / Notify methods (adapted for node-ble) ===

  writeValueAndWait(value, uuid, delay = -1, timeout = 5000) {
    const characteristic = this.characteristicsMap.get(uuid);
    const name = UUIDToName[uuid] || 'Unknown UUID';
    if (!characteristic) {
      return Promise.reject(new Error(`Characteristic ${uuid} not found`));
    }

    return this.btQueue.enqueue({
      operationName: `writeValueAndWait to ${name}(${uuid})`,
      delayMs: delay >= 0 ? delay : this.btQueue.defaultDelayMs,
      onStart: this.addDisconnectAbortHandler(`writeValueAndWait from ${name}(${uuid})`),
      executor: ({ addCleanup }) => withTimeout(async () => {
        try {
          // no extra D-Bus queries here: each costs a round trip on a Pi Zero
          // and delays time-critical handshake writes
          debug(`About to writeValue (with response): ${value.toString('hex')}`);

          await characteristic.writeValueWithResponse(value); // with response by default
          debug(`Tx ${value.toString('hex')} to ${name}(${uuid})`);
        } catch (err) {
          debug(`Tx ${value.toString('hex')} to ${name}(${uuid}) FAILED: ${err.message}`);
          throw err;
        }
      }, timeout, `Write And Wait timeout for ${name}(${uuid})`, addCleanup),
    });
  }

  readValueAndWait(uuid, firstByte = null, delay = -1, timeout = 3000) {
    const characteristic = this.characteristicsMap.get(uuid);
    const name = UUIDToName[uuid] || 'Unknown UUID';
    if (!characteristic) {
      return Promise.reject(new Error(`Characteristic ${uuid} not found`));
    }

    return this.btQueue.enqueue({
      operationName: `readValueAndWait from ${name}(${uuid})`,
      delayMs: delay >= 0 ? delay : this.btQueue.defaultDelayMs,
      onStart: this.addDisconnectAbortHandler(`readValueAndWait from ${name}(${uuid})`),
      executor: ({ addCleanup }) => withTimeout(async () => {
        try {
          const data = await characteristic.readValue();
          debug(`Rx ${data.toString('hex')} from ${name}(${uuid})`);

          if (!firstByte || data[0] === firstByte) {
            return data;
          }
          throw new Error(`received ${data.toString('hex')}, expecting ${firstByte.toString(16)}`);
        } catch (err) {
          debug(`Rx from ${name}(${uuid}) FAILED: ${err.message}`);
          throw err;
        }
      }, timeout, `Read timeout for ${name}(${uuid})`, addCleanup),
    });
  }

  setNotifyEnabledAndWait(enabled, uuid, timeout = 3000) {
    const name = UUIDToName[uuid] || 'Unknown UUID';
    const characteristic = this.characteristicsMap.get(uuid);
    if (!characteristic) {
      return Promise.reject(new Error(`Characteristic ${uuid} not found`));
    }

    debug(`setting notify to ${enabled} for ${name}(${uuid})`);

    return this.btQueue.enqueue({
      operationName: `setNotifyEnabledAndWait on ${name}(${uuid})`,
      delayMs: 0,
      onStart: this.addDisconnectAbortHandler(`setNotifyEnabledAndWait on ${name}(${uuid})`),
      executor: ({ addCleanup }) => withTimeout(async () => {
        if (enabled) {
          await this.ensureNotifying(characteristic);
        } else {
          await this.stopNotifying(characteristic);
        }
        debug(`Successfully set notify enabled for ${name}(${uuid}) to ${enabled}`);
      }, timeout, `Timeout enabling notifications for ${name}(${uuid})`, addCleanup),
    });
  }

  // GattCharacteristic is constructed with usePropsEvents, so the first
  // property read subscribes the bus to PropertiesChanged for that object
  // path. A new GATT tree is built every connection and BlueZ reuses the
  // same paths, so those listeners accumulate until Node warns at 11.
  rememberDeviceHelper(device) {
    if (!device || !device.helper) {
      return;
    }
    if (!this.deviceHelpers) {
      this.deviceHelpers = new Set();
    }
    this.deviceHelpers.add(device.helper);
  }

  releaseDeviceHelper(device) {
    if (!device || !device.helper) {
      return;
    }
    releaseBusHelper(device.helper);
    if (this.deviceHelpers) {
      this.deviceHelpers.delete(device.helper);
    }
  }

  releaseTrackedDeviceHelpers() {
    this.rememberDeviceHelper(this.device);
    if (!this.deviceHelpers) {
      this.deviceHelpers = new Set();
      return;
    }
    this.deviceHelpers.forEach((helper) => releaseBusHelper(helper));
  }

  releaseGattListeners() {
    const gatt = this.gattServer;
    this.gattServer = null;
    const known = this.characteristicsMap ? this.characteristicsMap.values() : [];
    const characteristics = new Set(known);

    // node-ble keeps the GATT tree on these properties.
    // eslint-disable-next-line no-underscore-dangle
    const services = gatt && gatt._services;
    if (services) {
      Object.values(services).forEach((service) => {
        releaseBusHelper(service.helper);
        // eslint-disable-next-line no-underscore-dangle
        const chars = service._characteristics || {};
        Object.values(chars).forEach((characteristic) => {
          characteristics.add(characteristic);
        });
      });
      releaseBusHelper(gatt.helper);
    }

    characteristics.forEach((characteristic) => {
      if (typeof characteristic.removeAllListeners === 'function') {
        characteristic.removeAllListeners();
      }
      releaseBusHelper(characteristic.helper);
    });

    if (this.characteristicsMap) {
      this.characteristicsMap.clear();
    }
    this.notifying = new WeakSet();
  }

  // node-ble's startNotifications() adds a new PropertiesChanged listener on
  // every call, so starting twice delivers every value twice. Start each
  // characteristic object at most once (objects are per connection).
  async ensureNotifying(characteristic) {
    this.notifying = this.notifying || new WeakSet();
    if (this.notifying.has(characteristic)) {
      return;
    }
    await characteristic.startNotifications();
    this.notifying.add(characteristic);
  }

  async stopNotifying(characteristic) {
    this.notifying = this.notifying || new WeakSet();
    if (!this.notifying.has(characteristic)) {
      return;
    }
    this.notifying.delete(characteristic);
    await characteristic.stopNotifications?.(); // if available
  }

  setupNotification(uuid, callback = null) {
    const characteristic = this.characteristicsMap.get(uuid);
    const name = UUIDToName[uuid] || 'Unknown UUID';
    if (!characteristic) {
      return Promise.reject(new Error(`Characteristic ${uuid} not found`));
    }

    return this.btQueue.enqueue({
      operationName: `setupNotification on ${name}(${uuid})`,
      delayMs: 0,
      onStart: this.addDisconnectAbortHandler(`setupNotification on ${name}(${uuid})`),
      executor: async () => {
        await this.ensureNotifying(characteristic);
        if (callback) {
          characteristic.on('valuechanged', callback); // ← changed from 'data'
        }
        debug(`Subscribed to ${name}(${uuid})`);
      },
    });
  }

  waitForNotification(uuid, firstByte = null, timeout = 3000) {
    const characteristic = this.characteristicsMap.get(uuid);
    const name = UUIDToName[uuid] || 'Unknown UUID';
    if (!characteristic) {
      return Promise.reject(new Error(`Characteristic ${uuid} not found`));
    }

    return this.btQueue.enqueue({
      operationName: `waitForNotification on ${name}(${uuid})`,
      delayMs: 0,
      onStart: this.addDisconnectAbortHandler(`waitForNotification on ${name}(${uuid})`),
      executor: ({ addCleanup }) => new Promise((resolve, reject) => {
        const dataHandler = (data) => {
          debug(`Rx ${data.toString('hex')} from ${name}(${uuid})`);
          if (!firstByte || data[0] === firstByte) {
            resolve(data);
          } else {
            reject(new Error(`Received ${data[0].toString(16)}, expected ${firstByte.toString(16)}`));
          }
        };

        const timer = setTimeout(() => {
          reject(new Error(`Timeout waiting for notification on ${name}(${uuid})`));
        }, timeout);

        characteristic.once('valuechanged', dataHandler); // ← changed from 'data'
        addCleanup(() => {
          clearTimeout(timer);
          characteristic.removeListener('valuechanged', dataHandler);
        });
      }),
    });
  }

  writeValueAndWaitForNotification(value, uuid, firstByte = null, delay = -1, timeout = 3000) {
    const characteristic = this.characteristicsMap.get(uuid);
    const name = UUIDToName[uuid] || 'Unknown UUID';
    if (!characteristic) {
      return Promise.reject(new Error(`Characteristic ${uuid} not found`));
    }

    return this.btQueue.enqueue({
      operationName: `writeValueAndWaitForNotification to ${name}(${uuid})`,
      delayMs: delay >= 0 ? delay : this.btQueue.defaultDelayMs,
      onStart: this.addDisconnectAbortHandler(`writeValueAndWaitForNotification to ${name}(${uuid})`),
      executor: ({ addCleanup }) => new Promise((resolve, reject) => {
        const dataHandler = (data) => {
          debug(`Rx ${data.toString('hex')} from ${name}(${uuid})`);
          if (!firstByte || data[0] === firstByte) {
            resolve(data);
          } else {
            reject(new Error(`Received ${data[0].toString(16)}, expected ${firstByte.toString(16)}`));
          }
        };

        const timer = setTimeout(() => {
          reject(new Error(`Timeout waiting for notification from ${name}(${uuid})`));
        }, timeout);

        characteristic.once('valuechanged', dataHandler);
        addCleanup(() => {
          clearTimeout(timer);
          characteristic.removeListener('valuechanged', dataHandler);
        });

        characteristic.writeValueWithResponse(value).then(() => {
          debug(`Tx ${value.toString('hex')} to ${name}(${uuid})`);
        }).catch((err) => {
          debug(`Tx FAILED: ${err.message}`);
          reject(err);
        });
      }),
    });
  }

  writeValueNoWait(value, uuid, delay = -1) {
    const characteristic = this.characteristicsMap.get(uuid);
    const name = UUIDToName[uuid] || 'Unknown UUID';
    if (!characteristic) {
      return Promise.reject(new Error(`Characteristic ${uuid} not found`));
    }

    return this.btQueue.enqueue({
      operationName: `writeValueNoWait to ${name}(${uuid})`,
      delayMs: delay >= 0 ? delay : this.btQueue.defaultDelayMs,
      onStart: this.addDisconnectAbortHandler(`writeValueNoWait to ${name}(${uuid})`),
      executor: async () => {
        await characteristic.writeValueWithoutResponse(value);
        debug(`Tx ${value.toString('hex')} to ${name}(${uuid}) (no response)`);
      },
    });
  }

  async isDevicePaired(adapter = null) {
    if (!this.deviceAddr) {
      debug('Unable to determine if device is paired: no deviceAddr set');
      return Promise.resolve(false);
    }

    const address = this.deviceAddr;

    const envAdapter = process.env.NOBLE_HCI_DEVICE_ID ? `hci${process.env.NOBLE_HCI_DEVICE_ID}` : null;

    const hci = envAdapter
      || adapter
      || 'hci0';

    const devicePath = `/org/bluez/${hci}/dev_${address
      .toUpperCase()
      .replace(/:/g, '_')}`;

    return this.btQueue.enqueue({
      operationName: `isDevicePaired ${address}`,

      executor: async (/* { addCleanup } */) => {
        try {
          const obj = await this.bus.getProxyObject(
            'org.bluez',
            devicePath,
          );

          const props = obj.getInterface(
            'org.freedesktop.DBus.Properties',
          );

          const paired = await props.Get(
            'org.bluez.Device1',
            'Paired',
          );

          return paired.value;
        } catch (err) {
          debug(
            `Error during query if device paired ${address}: ${err.message}`,
          );

          throw err;
        }
      },
    });
  }

  async createBond(maxRetries = 3, adapter = null) {
    if (!this.device) {
      return Promise.resolve(false);
    }

    const address = this.deviceAddr;

    const envAdapter = process.env.NOBLE_HCI_DEVICE_ID ? `hci${process.env.NOBLE_HCI_DEVICE_ID}` : null;

    const hci = envAdapter
      || adapter
      || 'hci0';

    const adapterPath = `/org/bluez/${hci}`;
    const devicePath = `${adapterPath}/dev_${address.toUpperCase().replace(/:/g, '_')}`;

    return this.btQueue.enqueue({
      operationName: `createBond ${address}`,

      executor: async (/* { addCleanup } */) => {
        let lastError = null;

        /* eslint-disable no-await-in-loop -- Authentication is a sequential state machine */
        for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
          try {
            debug(`createBond: Bonding attempt ${attempt}/${maxRetries} for ${address}`);

            // Small delay to let BlueZ register the device object
            if (attempt > 1) {
              await new Promise((r) => {
                setTimeout(r, 800 * attempt);
              });
            }

            const obj = await this.bus.getProxyObject('org.bluez', devicePath);
            const device = obj.getInterface('org.bluez.Device1');

            const propsIface = obj.getInterface('org.freedesktop.DBus.Properties');
            const props = await propsIface.GetAll('org.bluez.Device1');

            if (props?.Paired?.value) {
              debug(`createBond: ✅ Already bonded with ${address}`);
              return true;
            }

            debug(`createBond: 🔐 Calling Pair() on ${address}...`);

            try {
              // Use a timeout wrapper for Pair()
              const pairPromise = device.Pair();
              const timeoutPromise = new Promise((_, reject) => {
                setTimeout(() => reject(new Error('Pair() timed out')), 2000);
              });

              await Promise.race([pairPromise, timeoutPromise]);

              debug('createBond: Pair() call completed without error');
            } catch (err) {
              if (err.message.includes('timed out')) {
                debug('Pair() call timed out - checking status manually');
              } else {
                debug(`Pair() call error: ${err.message}`);
              }
            }

            // Wait a bit and verify
            await new Promise((r) => {
              setTimeout(r, 1500);
            });

            const updatedObj = await this.bus.getProxyObject('org.bluez', devicePath);

            const updatedPropsIface = updatedObj.getInterface('org.freedesktop.DBus.Properties');
            const updatedProps = await updatedPropsIface.GetAll('org.bluez.Device1');

            if (updatedProps?.Paired?.value) {
              debug(`createBond: ✅ Bonding succeeded with ${address}`);
              return true;
            }

            throw new Error('Pair() completed but Paired flag is still false');
          } catch (err) {
            lastError = err;
            debug(`createBond: Attempt ${attempt} failed: ${err.message}`);

            if (err.message.includes('interface not found')) {
              debug('createBond: BlueZ device object not ready yet - will retry');
            }

            if (attempt < maxRetries) {
              await new Promise((r) => {
                setTimeout(r, 1000);
              });
            }
          }
        }
        /* eslint-enable no-await-in-loop */

        debug(`createBond: ❌ All bonding attempts failed for ${address}. Last error: ${lastError?.message}`);
        return false;
      },
    });
  }

  async unpairDevice(adapter = null) {
    if (!this.deviceAddr) {
      debug('Unable to unpairDevice: no deviceAddr set');
      return Promise.resolve(false);
    }

    const address = this.deviceAddr;

    const envAdapter = process.env.NOBLE_HCI_DEVICE_ID ? `hci${process.env.NOBLE_HCI_DEVICE_ID}` : null;

    const hci = envAdapter
      || adapter
      || 'hci0';

    const adapterPath = `/org/bluez/${hci}`;

    const devicePath = `${adapterPath}/dev_${address
      .toUpperCase()
      .replace(/:/g, '_')}`;

    return this.btQueue.enqueue({
      operationName: `unpairDevice ${address}`,

      executor: async (/* { addCleanup } */) => {
        try {
          const obj = await this.bus.getProxyObject(
            'org.bluez',
            adapterPath,
          );

          const adapterInterface = obj.getInterface(
            'org.bluez.Adapter1',
          );

          await adapterInterface.RemoveDevice(devicePath);

          debug(`Successfully unpaired ${address}`);

          return true;
        } catch (err) {
          debug(`Failed to unpair ${address}: ${err.message}`);
          return false;
        }
      },
    });
  }
};
