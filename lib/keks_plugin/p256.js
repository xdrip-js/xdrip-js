// P-256 point wrapper around @noble/curves, exposing the elliptic-style
// methods used by the KEKS plugin (add, neg, mul, eq, getX, getY, encode).

const BN = require('bn.js');
const { p256 } = require('@noble/curves/nist');

const NoblePoint = p256.Point;
const { Fp } = NoblePoint;
const CURVE_N = new BN(p256.CURVE.n.toString(16), 16);

function bnToBigInt(value) {
  const bn = BN.isBN(value) ? value : new BN(value);
  const hex = bn.toString(16);
  return BigInt(`0x${hex === '' ? '0' : hex}`);
}

function bigIntToBn(value) {
  return new BN(value.toString(16), 16);
}

function toBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) return Buffer.from(bytes);
  if (Array.isArray(bytes)) return Buffer.from(bytes);
  throw new Error('Expected point bytes');
}

class Point {
  /**
   * @param {object|null} inner noble Point, or null for infinity / unusable coords
   * @param {{inf?: boolean, x?: bigint, y?: bigint}} meta
   */
  constructor(inner, meta = {}) {
    this.inner = inner;
    this.inf = Boolean(meta.inf);
    this.x = meta.x;
    this.y = meta.y;
  }

  static infinity() {
    return new Point(null, { inf: true });
  }

  static fromNoble(inner) {
    if (!inner || inner.is0()) return Point.infinity();
    const affine = inner.toAffine();
    return new Point(inner, { x: affine.x, y: affine.y });
  }

  static fromAffine(x, y) {
    const xb = typeof x === 'bigint' ? x : bnToBigInt(x);
    const yb = typeof y === 'bigint' ? y : bnToBigInt(y);
    try {
      return Point.fromNoble(NoblePoint.fromAffine({ x: xb, y: yb }));
    } catch (error) {
      // Coordinates that noble rejects (for example x >= p) are still stored
      // so callers can inspect them; validate() reports that they are unusable.
      return new Point(null, { x: xb, y: yb });
    }
  }

  static decode(bytes) {
    return Point.fromNoble(NoblePoint.fromBytes(toBuffer(bytes)));
  }

  isInfinity() {
    return this.inf;
  }

  validate() {
    if (this.inf) return true;
    if (!this.inner) return false;
    try {
      this.inner.assertValidity();
      return true;
    } catch (error) {
      return false;
    }
  }

  getX() {
    if (this.inf) {
      throw new Error('Cannot read X of the point at infinity');
    }
    return bigIntToBn(this.x);
  }

  getY() {
    if (this.inf) {
      throw new Error('Cannot read Y of the point at infinity');
    }
    return bigIntToBn(this.y);
  }

  eq(other) {
    if (!other) return false;
    if (this.inf || other.inf) return this.inf && other.inf;
    return this.x === other.x && this.y === other.y;
  }

  add(other) {
    if (this.inf) return other;
    if (other.inf) return this;
    if (!this.validate() || !other.validate() || !this.inner || !other.inner) {
      throw new Error('Cannot add P-256 points with invalid coordinates');
    }
    return Point.fromNoble(this.inner.add(other.inner));
  }

  neg() {
    if (this.inf) return this;
    if (!this.validate() || !this.inner) {
      throw new Error('Cannot negate a P-256 point with invalid coordinates');
    }
    return Point.fromNoble(this.inner.negate());
  }

  mul(k) {
    const kr = (BN.isBN(k) ? k : new BN(k)).umod(CURVE_N);
    if (kr.isZero() || this.inf) return Point.infinity();
    if (!this.validate() || !this.inner) {
      throw new Error('Cannot multiply a P-256 point with invalid coordinates');
    }
    return Point.fromNoble(this.inner.multiply(bnToBigInt(kr)));
  }

  encode(encoding, compact) {
    const bytes = this.toBuffer(Boolean(compact));
    if (encoding === 'array') return Array.from(bytes);
    return bytes;
  }

  toBuffer(compressed = false) {
    if (this.inf) {
      throw new Error('Cannot encode the point at infinity');
    }
    const xBytes = this.getX().toArrayLike(Buffer, 'be', 32);
    if (compressed) {
      const prefix = this.getY().isOdd() ? 0x03 : 0x02;
      return Buffer.concat([Buffer.from([prefix]), xBytes]);
    }
    const yBytes = this.getY().toArrayLike(Buffer, 'be', 32);
    return Buffer.concat([Buffer.from([0x04]), xBytes, yBytes]);
  }
}

function recoverY(xBn) {
  const x = Fp.create(bnToBigInt(xBn));
  const rhs = Fp.add(
    Fp.add(Fp.mul(Fp.sqr(x), x), Fp.mul(Fp.create(p256.CURVE.a), x)),
    Fp.create(p256.CURVE.b),
  );
  return bigIntToBn(Fp.sqrt(rhs));
}

const G = Point.fromNoble(NoblePoint.BASE);

const curve = {
  n: CURVE_N,
  g: G,
  point(x, y) {
    if (x == null && y == null) return Point.infinity();
    return Point.fromAffine(x, y);
  },
  decodePoint(bytes) {
    return Point.decode(bytes);
  },
  validate(point) {
    return point.validate();
  },
};

module.exports = {
  Point,
  G,
  n: CURVE_N,
  curve,
  recoverY,
};
