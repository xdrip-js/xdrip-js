// calc.js
// JavaScript port of jamorham.keks.Calc (J-PAKE implementation)

const debug = require('debug')('keks-calc');
const crypto = require('crypto');
const Curve = require('./curve');
const ZKP = require('./zkp');
const BLEPacket = require('./ble-packet');
const DSAChallenger = require('./dsa-challenger');
const Util = require('./util');

class Calc {
  static getRound12Packet(context, part2 = false) {
    const key = part2 ? context.keyB : context.keyA;

    // in this case we are sending it to the other side
    // so we need to use the other side's context
    const party = context.role === 'bob' ? context.alice : context.bob;
    debug(`${context.role} creating round${part2 ? 2 : 1} packet with party = ${party}`);

    // Cache ZKP per key to avoid regenerating random
    if (!key.zkpCache || key.zkpCache.party !== party) {
      key.zkpCache = new ZKP(Curve.G, key, party);
    }

    const zkp = key.zkpCache;

    return new BLEPacket(zkp.getProof(), key.publicKey, zkp.getGv());
  }

  static getRound1Packet(context) {
    return Calc.getRound12Packet(context, false);
  }

  static getRound2Packet(context) {
    return Calc.getRound12Packet(context, true);
  }

  static validateRound1Packet(p, party) {
    if (!p) return false;
    debug(`validateRound1Packet: ${p} ${party}`);
    return ZKP.validateZeroKnowledgeProof(
      Curve.G,
      p.publicKeyPoint1,
      p.publicKeyPoint2,
      p.hash,
      party,
    );
  }

  static validateRound1PacketContext(context) {
    const party = context.role === 'bob' ? context.bob : context.alice;

    return Calc.validateRound1Packet(context.getRound1Packet(), party);
  }

  static validateRound2PacketContext(context) {
    const party = context.role === 'bob' ? context.bob : context.alice;

    return Calc.validateRound1Packet(context.getRound2Packet(), party);
  }

  static getRound3Packet(context) {
    const packet1 = context.getRound1Packet();
    const packet2 = context.getRound2Packet();

    if (!packet1 || !packet2) {
      debug(`getRound3Packet but ${!packet1 ? 'do not have' : 'have'} packet1 and ${!packet2 ? 'do not have' : 'have'} packet2`);
      return null;
    }

    const x1 = context.keyA.publicKey;
    const x2 = context.keyB.privateKey;
    const x3 = packet1.publicKeyPoint1.point;
    const x4 = packet2.publicKeyPoint1.point;

    if (!x3.validate() || !x4.validate()) {
      debug('getRound3Packet: sensor point is not on the curve');
      return null;
    }

    const s = context.getPasswordBigInteger();

    const x2s = x2.mul(s).umod(Curve.Q);
    const x134 = x1.add(x3).add(x4);
    const A = Curve.mul(x134, x2s);

    const party = context.role === 'bob' ? context.alice : context.bob;

    const zkp = new ZKP(x134, { privateKey: x2s, publicKey: A }, party);

    return new BLEPacket(zkp.getProof(), A, zkp.getGv());
  }

  static validateRound3Packet(context) {
    const round1Packet = context.getRound1Packet();
    const round3Packet = context.getRound3Packet();
    if (!round1Packet || !round3Packet) return false;

    const x1 = context.keyA.publicKey;
    const x2 = context.keyB.publicKey;
    const x3 = round1Packet.publicKeyPoint1.point;

    if (!x1.validate() || !x2.validate() || !x3.validate()) {
      return false;
    }

    const g = x1.add(x2).add(x3);
    const public1 = round3Packet.publicKeyPoint1;

    const party = context.role === 'bob' ? context.bob : context.alice;

    return ZKP.validateZeroKnowledgeProof(
      g,
      public1,
      round3Packet.publicKeyPoint2,
      round3Packet.hash,
      party,
    );
  }

  static getSharedKey(context) {
    if (!context.getRound3Packet()) {
      debug('getSharedKey: round3Packet is null - returning null');
      return null;
    }

    const point1 = context.getRound3Packet().publicKeyPoint1.point;
    const x2 = context.keyB.privateKey;
    const x4 = context.getRound2Packet().publicKeyPoint1.point;
    if (!point1.validate() || !x4.validate()) {
      debug('getSharedKey: point is not on the curve');
      return null;
    }
    const s = context.getPasswordBigInteger();

    const x2s = x2.mul(s).umod(Curve.Q);
    const gx4X2s = Curve.mul(x4, x2s);

    const temp = point1.add(gx4X2s.neg());
    const keyPoint = Curve.mul(temp, x2);

    // Extract X coordinate as 32-byte big-endian buffer
    const xBytes = keyPoint.getX().toArrayLike(Buffer, 'be', 32);

    // Final SHA-256 hash
    const sharedKey = crypto.createHash('sha256').update(xBytes).digest();

    debug(`getSharedKey: calculated shared key = ${Util.bytesToHex(sharedKey).slice(0, 4)}…`);
    return sharedKey;
  }

  static getShortSharedKey(context) {
    if (!context.savedKey) {
      const full = Calc.getSharedKey(context);

      if (full) {
        context.savedKey = full.slice(0, 16);
      } else {
        context.savedKey = null;
      }
    }

    return context.savedKey;
  }

  static calculateHash(context) {
    const data = context.challenge;
    let key = context.savedKey;

    if (!key) {
      key = Calc.getShortSharedKey(context);
    }

    if (!key) {
      debug('failed to calculateHash - no key');
      return null;
    }

    debug(`calculating hash with challenge ${Util.bytesToHex(data)}`);

    const doubleData = Buffer.concat([data, data]);

    const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
    cipher.setAutoPadding(false);
    const aesBytes = Buffer.concat([cipher.update(doubleData), cipher.final()]).slice(0, 8);

    debug(`calculated hash ${Util.bytesToHex(aesBytes)}`);
    return aesBytes;
  }

  static challenger(bytes, challenge) {
    return new DSAChallenger(bytes).response(challenge.subarray(2));
  }
}

module.exports = Calc;
