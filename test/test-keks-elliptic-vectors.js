const { expect } = require('chai');
const BN = require('bn.js');

const Curve = require('../lib/keks_plugin/curve');
const { JECPoint } = require('../lib/keks_plugin/jec-point');
const Plugin = require('../lib/keks_plugin/plugin');
const Calc = require('../lib/keks_plugin/calc');
const vectors = require('./fixtures/elliptic-p256-vectors.json');

function hexPoint(P) {
  return {
    x: P.getX().toString(16).padStart(64, '0'),
    y: P.getY().toString(16).padStart(64, '0'),
  };
}

function pointFromHex(p) {
  return Curve.curve.point(new BN(p.x, 16), new BN(p.y, 16));
}

describe('KEKS: elliptic cross-check vectors', () => {
  afterEach(() => {
    Curve.clearFixedExponent();
    Plugin.instance = null;
  });

  it('matches captured generator encodings', () => {
    const g = Curve.G;
    expect(hexPoint(g)).to.deep.equal({ x: vectors.generator.x, y: vectors.generator.y });
    expect(new JECPoint(g).toBytes().toString('hex')).to.equal(vectors.generator.jecBytes);
    expect(new JECPoint(g).getEncoded(false).toString('hex')).to.equal(vectors.generator.jecUncompressed);
    expect(new JECPoint(g).getEncoded(true).toString('hex')).to.equal(vectors.generator.jecCompressed);
    expect(Buffer.from(g.encode('array', false)).toString('hex')).to.equal(vectors.generator.uncompressed);
    expect(Buffer.from(g.encode('array', true)).toString('hex')).to.equal(vectors.generator.compressed);
  });

  it('matches captured multiplies, including both y signs and k = n-2', () => {
    vectors.muls.forEach((m) => {
      const k = new BN(m.k, 16);
      if (m.kind === 'G') {
        const result = Curve.mul(Curve.G, k);
        if (m.result.inf) {
          expect(result.isInfinity()).to.equal(true);
        } else {
          expect(hexPoint(result)).to.deep.equal({ x: m.result.x, y: m.result.y });
          expect(new JECPoint(result).getEncoded(true).toString('hex')).to.equal(m.result.jecCompressed);
        }
        return;
      }

      const P = pointFromHex(m.P);
      expect(hexPoint(Curve.mul(P, k))).to.deep.equal({ x: m.result.x, y: m.result.y });
      expect(hexPoint(Curve.mul(P.neg(), k))).to.deep.equal({ x: m.neg.x, y: m.neg.y });
    });

    const sample = pointFromHex(vectors.muls.find((m) => m.kind === 'P').P);
    const nMinus2 = Curve.n.subn(2);
    expect(hexPoint(Curve.mul(Curve.G, nMinus2))).to.deep.equal({
      x: vectors.nMinus2.G.x,
      y: vectors.nMinus2.G.y,
    });
    expect(hexPoint(Curve.mul(sample, nMinus2))).to.deep.equal({
      x: vectors.nMinus2.P.x,
      y: vectors.nMinus2.P.y,
    });
    expect(hexPoint(Curve.mul(sample.neg(), nMinus2))).to.deep.equal({
      x: vectors.nMinus2.Pneg.x,
      y: vectors.nMinus2.Pneg.y,
    });
  });

  it('matches captured additions, negation, and encodings', () => {
    const A = pointFromHex(vectors.adds.A);
    const B = pointFromHex(vectors.adds.B);
    expect(hexPoint(A.add(B))).to.deep.equal({ x: vectors.adds.sum.x, y: vectors.adds.sum.y });
    expect(hexPoint(A.add(A))).to.deep.equal({ x: vectors.adds.doubleA.x, y: vectors.adds.doubleA.y });
    expect(hexPoint(A.add(B.neg()))).to.deep.equal({ x: vectors.adds.sub.x, y: vectors.adds.sub.y });
    expect(A.neg().getX().eq(A.getX())).to.equal(true);
    expect(A.neg().getY().eq(A.getY())).to.equal(false);
    expect(A.neg().neg().eq(A)).to.equal(true);
  });

  it('keeps off-curve points inspectable with validate() false', () => {
    const bad = JECPoint.pointFromBytes(Buffer.alloc(32, 1), Buffer.alloc(32, 2));
    expect(bad.point.validate()).to.equal(false);
    expect(bad.point.isInfinity()).to.equal(false);
    expect(bad.getEncoded(false).toString('hex')).to.equal(vectors.invalidPoint.encoded);
    expect(() => bad.point.add(Curve.G)).to.throw('invalid coordinates');
    expect(() => bad.point.mul(new BN(2))).to.throw('invalid coordinates');
    expect(() => Curve.mul(bad.point, new BN(2))).to.throw('invalid coordinates');
  });

  it('matches deterministic Alice/Bob packets and shared key', () => {
    const alice = new Plugin(
      '1235',
      'alice',
      '2e0ccbb6b93f04a17951278a0907a6b3796d616c1bb61e97e967e3aa3647d61b',
      '601638dcc1dfc73375c994693c8a9797433a2b14691ea55f2297ce94afe8c74f',
      'e805590af85eee6cdc784486127a6e234912a0f5727b50c981fce8d59dc5340c',
    );
    const bob = new Plugin(
      '1235',
      'bob',
      'e349cd5d8d3f587bc3f5ce2301f36a3f412102fc069deabd96273665fb52ba75',
      '87357c1da8746e4db99c114a2f250f8179d6da3517dd15ef7693fa02365c3538',
      'c22afca430464def5e0a64252bdcfb0c516bc1f0d3c3e693fee90d0673750dac',
    );

    expect(Buffer.from(Calc.getRound1Packet(alice.context).output()).toString('hex'))
      .to.equal(vectors.packets.r1a);
    expect(Buffer.from(Calc.getRound1Packet(bob.context).output()).toString('hex'))
      .to.equal(vectors.packets.r1b);
    expect(Buffer.from(Calc.getRound2Packet(alice.context).output()).toString('hex'))
      .to.equal(vectors.packets.r2a);
    expect(Buffer.from(Calc.getRound2Packet(bob.context).output()).toString('hex'))
      .to.equal(vectors.packets.r2b);

    alice.amConnected();
    bob.amConnected();
    let an = bob.aNext();
    alice.receivedResponse(an[0]);
    alice.changeState(Plugin.Round1);
    [[Plugin.Round1, Plugin.Round2], [Plugin.Round2, Plugin.Round3], [Plugin.Round3, Plugin.RequestAuth]]
      .forEach(([round, next]) => {
        const bn = alice.aNext();
        bob.receivedData(bn[1]);
        an = bob.aNext();
        alice.changeState(round);
        alice.receivedData(an[1]);
        alice.changeState(next);
      });

    expect(Buffer.from(alice.getSharedKey()).toString('hex')).to.equal(vectors.shared.alice);
    expect(Buffer.from(bob.getSharedKey()).toString('hex')).to.equal(vectors.shared.bob);
  });
});
