/* eslint-disable no-console */
const Transmitter = require('..');

const id = process.argv[2];
const getMessages = () => [{
  date: Date(),
  type: 'BatteryStatus',
}];

let savedKey = null;
let macAddress = null;

const startCycle = () => {
  // Pass surviving state: transmitter id and any saved G7 key / MAC.
  const transmitter = new Transmitter(id, getMessages, savedKey, macAddress);

  transmitter.on('glucose', (glucose) => console.log(`got glucose at ${glucose.readDate}: ${glucose.glucose}, filtered: ${glucose.filtered}, unfiltered: ${glucose.unfiltered}`));
  transmitter.on('calibrationData', (calibration) => console.log(`calibration data: last calibrated at ${calibration.glucose} on ${calibration.date}`));
  transmitter.on('batteryStatus', (status) => console.log(`battery status: ${status.status}, voltagea: ${status.voltagea}, voltageb: ${status.voltageb}`));
  transmitter.on('sensorKey', (sensorKey) => {
    savedKey = sensorKey.key;
    macAddress = sensorKey.address;
  });

  // After each cycle, shut this Transmitter down and construct a new one.
  // start() on a shut-down object is ignored.
  transmitter.on('disconnect', async () => {
    await transmitter.shutdown();
    startCycle();
  });
};

startCycle();
