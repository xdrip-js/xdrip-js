// curve.js

const crypto = require('crypto');
const BN = require('bn.js');
const debug = require('debug')('keks-calc');
const p256 = require('./p256');

const { curve: p256Curve, G, n } = p256;

function ecdh(k) {
  const e = crypto.createECDH('prime256v1');
  e.setPrivateKey(Buffer.from(k.toString(16, 64), 'hex'));
  return e;
}

function ecdhPublic(k) {
  return p256Curve.decodePoint(ecdh(k).getPublicKey());
}

function toExponent(exponent) {
  if (BN.isBN(exponent)) return exponent;
  if (Buffer.isBuffer(exponent) || exponent instanceof Uint8Array) {
    return new BN(exponent);
  }
  if (typeof exponent === 'string') {
    return new BN(exponent, 16);
  }
  return new BN(exponent);
}

function randomExponent() {
  for (;;) {
    const candidate = new BN(crypto.randomBytes(32));
    if (!candidate.isZero() && candidate.cmp(n) < 0) {
      return candidate;
    }
  }
}

let fixedExponent = null; // Will hold a custom exponent if set

const curve = {
  name: 'secp256r1',
  G,
  curve: p256Curve,
  Q: n,
  n,
  QM1: n.subn(1),
  CURVE_BITS: 256,
  FIELD_SIZE: 32,
  PACKET_SIZE: 32 * 5,

  /**
   * Set a fixed exponent to be returned by getExponent().
   * Useful for testing, deterministic behavior, or initialization.
   * @param {BN|string|number|Buffer} exponent - BN, hex string, number, or Buffer
   */
  setFixedExponent(exponent) {
    if (exponent === null) {
      fixedExponent = null;
      debug('Fixed curve exponent cleared - will use random');
      return;
    }

    fixedExponent = toExponent(exponent);
    debug(`Fixed curve exponent set: ${fixedExponent.toString(16)}`);
  },

  /**
   * Returns either the fixed exponent (if set) or a new random one.
   * @returns {BN} Private key (exponent) as BigNumber
   */
  getExponent() {
    if (fixedExponent !== null) {
      return fixedExponent;
    }

    return randomExponent();
  },

  // Optional: Check if fixed exponent is active
  isUsingFixedExponent() {
    return fixedExponent !== null;
  },

  // Clear fixed exponent and go back to random
  clearFixedExponent() {
    fixedExponent = null;
    debug('Fixed curve exponent cleared');
  },

  /**
   * k * P on P-256, computed by OpenSSL (Node crypto ECDH) instead of the
   * pure-JS multiply. Same result as P.mul(k). On the collector's Pi Zero the
   * JS multiply takes hundreds of milliseconds and a real G7 allows only
   * ~3.3 s per J-PAKE phase; OpenSSL takes 1-9 ms.
   * @param {Point} P P-256 point
   * @param {BN} k scalar
   * @returns {Point}
   */
  mul(P, k) {
    const kr = k.umod(n);
    if (kr.isZero() || P.isInfinity()) return p256Curve.point(null, null);
    if (!P.validate()) {
      throw new Error('Cannot multiply a P-256 point with invalid coordinates');
    }
    try {
      if (P.eq(G)) return ecdhPublic(kr);
      if (kr.eq(n.subn(1))) return P.neg();
      const pub = Buffer.from(P.encode('array', false));
      const x = new BN(ecdh(kr).computeSecret(pub));
      // y from the curve equation; p = 3 mod 4 so sqrt is a single pow
      const Q = p256Curve.point(x, p256.recoverY(x));
      // pick the y sign: x((k+1)P) must equal x(Q + P)
      const x1 = new BN(ecdh(kr.addn(1).umod(n)).computeSecret(pub));
      return Q.add(P).getX().eq(x1) ? Q : Q.neg();
    } catch (error) {
      debug(`OpenSSL multiply failed (${error.message}); using JS fallback`);
      return P.mul(kr);
    }
  },
};

module.exports = curve;
