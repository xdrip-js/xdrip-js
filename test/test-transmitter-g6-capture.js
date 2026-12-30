const chai = require('chai');

chai.should();

const { CGMServiceCharacteristic: uuid } = require('../lib/bluetooth-services');
const AuthChallengeRxMessage = require('../lib/messages/auth-challenge-rx-message');
const AuthStatusRxMessage = require('../lib/messages/auth-status-rx-message');
const CalibrationDataRxMessage = require('../lib/messages/calibration-data-rx-message');
const D0UnknownRxMessage = require('../lib/messages/d0-unknown-rx-message');
const GlucoseRxMessage = require('../lib/messages/glucose-rx-message');
const TransmitterTimeRxMessage = require('../lib/messages/transmitter-time-rx-message');
const BatteryStatusRxMessage = require('../lib/messages/battery-status-rx-message');
const BatteryStatusTxMessage = require('../lib/messages/battery-status-tx-message');
const SessionStartRxMessage = require('../lib/messages/session-start-rx-message');
const SessionStartTxMessage = require('../lib/messages/session-start-tx-message');
const BackfillTxMessage = require('../lib/messages/backfill-tx-message-g6');
const BackfillParser = require('../lib/backfill-parser-g6');
const Glucose = require('../lib/glucose');
const { makeG7Transmitter, Transmitter } = require('./helpers/g7-transmitter');

// Live G6 8Q6KE8 (advertised as DexcomE8) on 2026-12-21, display slot 1.
// Auth status 05 01 02: authenticated, not bonded, so the rig sent keep-alive
// 06 3c and bond request 07. The sensor reply was D0 rather than 2f, which is
// why filtered/unfiltered were missing. Calibration glucose was 0 at time 0.
const ID = '8Q6KE8';
const AUTH_REQUEST = '01a8abec6a120c2d0d01';
const AUTH_CHALLENGE = '0302689efaeb26a93d1a686cc6fd7984dd';
const AUTH_RESPONSE = '04d1a0d2a2554e2bf4';
const AUTH_STATUS = '050102';
const GLUCOSE_RX = '4f00ef130000e25f1700b20006f69b00a08b';
const TIME_RX = '2500ed5f1700bb1a0d0001000000c494';
const SENSOR_RX = 'd0002715';
const CALIBRATION_RX = '3300324a006e011400580200000000000001692c';

describe('G6 capture 8Q6KE8', () => {
  it('accepts DexcomE8 and rejects a different transmitter suffix', () => {
    const { transmitter } = makeG7Transmitter({ id: ID, options: { autoStart: false } });
    transmitter.shouldConnect('DexcomE8', 'D0:55:F3:0B:92:16', -60).should.equal(true);
    transmitter.shouldConnect('DexcomE9', 'D0:55:F3:0B:92:16', -60).should.equal(false);
    transmitter.shouldConnect('DXCME8', 'D0:55:F3:0B:92:16', -60).should.equal(false);
  });

  it('checks the transmitter hash and answers the captured challenge', () => {
    const request = Buffer.from(AUTH_REQUEST, 'hex');
    const challenge = new AuthChallengeRxMessage(Buffer.from(AUTH_CHALLENGE, 'hex'));
    const token = request.subarray(1, 9);

    challenge.tokenHash.equals(Transmitter.calculateHash(token, ID)).should.equal(true);
    Transmitter.calculateHash(challenge.challenge, ID)
      .equals(Buffer.from(AUTH_RESPONSE, 'hex').subarray(1))
      .should.equal(true);
  });

  it('treats 05 01 02 as authenticated but not bonded', () => {
    const status = new AuthStatusRxMessage(Buffer.from(AUTH_STATUS, 'hex'));
    status.authenticated.should.equal(1);
    status.bonded.should.equal(2);
    status.isAuthenticated().should.equal(true);
    status.isBonded().should.equal(false);
  });

  it('bonds with keep-alive 60 then 07 when the captured status is not bonded', async () => {
    const { transmitter, written } = makeG7Transmitter({
      id: ID,
      options: { autoStart: false, displayType: 1 },
    });
    transmitter.manager.readValueAndWait = async () => {
      const authWrites = written.filter((w) => w.characteristic === uuid.Authentication);
      if (authWrites.length === 1) {
        const token = authWrites[0].data.subarray(1, 9);
        const tokenHash = Transmitter.calculateHash(token, ID);
        const challenge = Buffer.from(AUTH_CHALLENGE, 'hex').subarray(9);
        return Buffer.concat([Buffer.from([0x03]), tokenHash, challenge]);
      }
      return Buffer.from(AUTH_STATUS, 'hex');
    };

    await transmitter.authenticateAndPairG6();

    const auth = written.filter((w) => w.characteristic === uuid.Authentication)
      .map((w) => w.data.toString('hex'));
    const challenge = Buffer.from(AUTH_CHALLENGE, 'hex').subarray(9);
    auth[0].should.match(/^01[0-9a-f]{16}01$/);
    auth[1].should.equal(`04${Transmitter.calculateHash(challenge, ID).toString('hex')}`);
    auth[2].should.equal('063c');
    auth[3].should.equal('07');
  });

  it('parses the glucose and time messages from this read', () => {
    const glucose = new GlucoseRxMessage(Buffer.from(GLUCOSE_RX, 'hex'));
    const time = new TransmitterTimeRxMessage(Buffer.from(TIME_RX, 'hex'));
    const activation = new Date('2026-12-04T05:44:41.810Z');
    const reading = new Glucose(glucose, time, activation, null, -60);

    glucose.sequence.should.equal(5103);
    glucose.timestamp.should.equal(1531874);
    glucose.glucose.should.equal(178);
    glucose.state.should.equal(6);
    glucose.trend.should.equal(-10);
    glucose.glucoseIsDisplayOnly.should.equal(false);

    time.currentTime.should.equal(1531885);
    time.sessionStartTime.should.equal(858811);

    reading.inSession.should.equal(true);
    reading.glucose.should.equal(178);
    reading.sessionStartDate.getTime().should.equal(activation.getTime() + 858811 * 1000);
    reading.readDate.getTime().should.equal(activation.getTime() + 1531874 * 1000);
    chai.expect(reading.filtered).to.equal(undefined);
    chai.expect(reading.unfiltered).to.equal(undefined);
  });

  it('parses the D0 sensor reply that carries no filtered counts', () => {
    const message = new D0UnknownRxMessage(Buffer.from(SENSOR_RX, 'hex'));
    message.value1.should.equal(0);
  });

  it('returns no sensor message when the transmitter answers D0', async () => {
    const { transmitter } = makeG7Transmitter({ id: ID, options: { autoStart: false } });
    transmitter.manager.replies.push(Buffer.from(SENSOR_RX, 'hex'));
    chai.expect(await transmitter.readSensorMessage()).to.equal(null);
  });

  it('parses the calibration reply as glucose 0 at transmitter time 0', () => {
    const message = new CalibrationDataRxMessage(Buffer.from(CALIBRATION_RX, 'hex'));
    message.glucose.should.equal(0);
    message.timestamp.should.equal(0);
  });
});

// Same G6, earlier sessions. Battery and session start are the raw Control
// packets. Backfill is the two Backfill notifications plus the Control request.
// The 0x51 control reply was logged only as fields, and version only as the
// merged object, so those bytes are not asserted here.
const BATTERY_TX = '222004';
const BATTERY_RX = '2300360124010f1e6f92';
const SESSION_TX = '26bb1a0d00ba6e1f6bf00ae40c0000c705';
const SESSION_RX = '270005bb1a0d00bb1a0d006d1b0d000ed5';
const BACKFILL_TX = '5005020041d613004eda1300';
const BACKFILL_NOTES = [
  '01c0eb10000032d71300990006005ed813009800',
  '02c006008ad9130098000600',
];

describe('G6 capture battery, session start, and backfill', () => {
  it('parses the 10-byte battery reply with no resistance', () => {
    const message = new BatteryStatusRxMessage(Buffer.from(BATTERY_RX, 'hex'));
    message.status.should.equal(0);
    message.voltagea.should.equal(310);
    message.voltageb.should.equal(292);
    chai.expect(message.resist).to.equal(null);
    message.runtime.should.equal(15);
    message.temperature.should.equal(30);
    new BatteryStatusTxMessage().data.toString('hex').should.equal(BATTERY_TX);
  });

  it('sends BatteryStatus and emits the captured reply', async () => {
    const { transmitter, written } = makeG7Transmitter({
      id: ID,
      options: { autoStart: false },
      replies: [Buffer.from(BATTERY_RX, 'hex')],
    });
    const seen = [];
    transmitter.on('batteryStatus', (message) => seen.push(message));

    await transmitter.sendCommand({ type: 'BatteryStatus', date: 0 });

    written[0].data.toString('hex').should.equal(BATTERY_TX);
    seen.should.have.length(1);
    seen[0].voltagea.should.equal(310);
    seen[0].runtime.should.equal(15);
    seen[0].temperature.should.equal(30);
  });

  it('parses the session-start reply and rebuilds the request for code 5937', () => {
    const message = new SessionStartRxMessage(Buffer.from(SESSION_RX, 'hex'));
    message.status.should.equal(0);
    message.received.should.equal(5);
    message.requestedStartTime.should.equal(858811);
    message.sessionStartTime.should.equal(858811);
    message.transmitterTime.should.equal(858989);

    const now = Date.now;
    Date.now = () => 0x6b1f6eba * 1000;
    try {
      new SessionStartTxMessage(858811, '5937').data.toString('hex').should.equal(SESSION_TX);
    } finally {
      Date.now = now;
    }
  });

  it('requests the captured backfill window and parses the three readings', () => {
    const tx = new BackfillTxMessage(1300033, 1301070);
    tx.data.toString('hex').startsWith(BACKFILL_TX).should.equal(true);

    const activation = new Date(1797663356958 - 1300274 * 1000);
    const parser = new BackfillParser(activation);
    parser.setBackfillRxMessage({ timestampEnd: 1300874 });
    BACKFILL_NOTES.forEach((hex) => parser.push(Buffer.from(hex, 'hex')));

    parser.parse().should.deep.equal([
      { time: 1797663356958, glucose: 153, type: 6, trend: 0 },
      { time: 1797663656958, glucose: 152, type: 6, trend: 0 },
      { time: 1797663956958, glucose: 152, type: 6, trend: 0 },
    ]);
  });
});
