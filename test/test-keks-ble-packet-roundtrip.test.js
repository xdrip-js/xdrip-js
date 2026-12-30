// test/ble-packet-roundtrip.test.js
// Test that BLEPacket correctly parses its own output (round-trip serialization)

const { expect } = require('chai');

const BLEPacket = require('../lib/keks_plugin/ble-packet');
const { JECPoint } = require('../lib/keks_plugin/jec-point');
const curve = require('../lib/keks_plugin/curve');

function randomPoint() {
  return curve.mul(curve.G, curve.getExponent());
}

describe('KEKS: BLEPacket round-trip serialization', () => {
  it('should correctly parse its own output', () => {
    const proof = curve.getExponent();
    const pub1 = randomPoint();
    const pub2 = randomPoint();

    const jecPub1 = new JECPoint(pub1);
    const jecPub2 = new JECPoint(pub2);

    const originalPacket = new BLEPacket(proof, jecPub1, jecPub2);
    const serialized = originalPacket.output();

    expect(serialized).to.have.length(curve.PACKET_SIZE); // 160

    const parsedPacket = BLEPacket.parse(serialized);

    expect(parsedPacket).to.not.be.null;
    expect(parsedPacket.hash.eq(originalPacket.hash)).to.be.true;

    expect(parsedPacket.publicKeyPoint1.point.getX().eq(originalPacket.publicKeyPoint1.point.getX())).to.be.true;
    expect(parsedPacket.publicKeyPoint1.point.getY().eq(originalPacket.publicKeyPoint1.point.getY())).to.be.true;

    expect(parsedPacket.publicKeyPoint2.point.getX().eq(originalPacket.publicKeyPoint2.point.getX())).to.be.true;
    expect(parsedPacket.publicKeyPoint2.point.getY().eq(originalPacket.publicKeyPoint2.point.getY())).to.be.true;
  });

  it('should handle multiple random packets', () => {
    for (let i = 0; i < 10; i += 1) {
      const proof = curve.getExponent();
      const pub1 = randomPoint();
      const pub2 = randomPoint();

      const original = new BLEPacket(proof, new JECPoint(pub1), new JECPoint(pub2));
      const serialized = original.output();
      const parsed = BLEPacket.parse(serialized);

      expect(parsed.hash.eq(original.hash)).to.be.true;
      expect(parsed.publicKeyPoint1.point.eq(original.publicKeyPoint1.point)).to.be.true;
      expect(parsed.publicKeyPoint2.point.eq(original.publicKeyPoint2.point)).to.be.true;
    }
  });
});
