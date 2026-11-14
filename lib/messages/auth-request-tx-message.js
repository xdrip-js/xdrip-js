const Util = require('../keks_plugin/util'); // For getRandomKey()

const opcode = 0x1;

function AuthRequestTxMessage(displayType) {
  const id = Util.getRandomKey(); // 16 bytes from crypto.randomBytes(16)
  this.singleUseToken = Buffer.allocUnsafe(8).fill(id);

  this.data = Buffer.concat([
    Buffer.from([opcode]),
    this.singleUseToken,
    Buffer.from([displayType]),
  ]);
}

AuthRequestTxMessage.opcode = opcode;

module.exports = AuthRequestTxMessage;
