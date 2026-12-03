// 模擬 Face ID（軟體版的通行密鑰）：產生跟 iPhone 一樣格式的註冊和登入簽章，給測試用
// 防什麼：測試不用真的手機就能走完 Face ID 註冊、登入
// 抓不到什麼：真實 iPhone 的特殊行為（例如 iCloud 鑰匙圈同步），那要上線後用真手機驗
import crypto from 'node:crypto';

const b64u = b => Buffer.from(b).toString('base64url');
const sha256 = b => crypto.createHash('sha256').update(b).digest();

// 極簡 CBOR 編碼，只支援這裡用到的型別
function cbor(v) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  };
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('cbor: 不支援的型別');
}

export class FakePasskey {
  constructor({ rpId, origin }) {
    this.rpId = rpId; this.origin = origin;
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.priv = privateKey;
    const jwk = publicKey.export({ format: 'jwk' });
    this.x = Buffer.from(jwk.x, 'base64url'); this.y = Buffer.from(jwk.y, 'base64url');
    this.credId = crypto.randomBytes(16);
    this.counter = 0;
  }
  get id() { return b64u(this.credId); }

  authData(flags, withCred) {
    const parts = [sha256(this.rpId), Buffer.from([flags])];
    const c = Buffer.alloc(4); c.writeUInt32BE(this.counter); parts.push(c);
    if (withCred) {
      const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, this.x], [-3, this.y]]));
      const len = Buffer.alloc(2); len.writeUInt16BE(this.credId.length);
      parts.push(Buffer.alloc(16), len, this.credId, cose);
    }
    return Buffer.concat(parts);
  }
  clientData(type, challenge, origin) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: origin || this.origin, crossOrigin: false }));
  }

  // options = 伺服器 /api/register/options 回的 options
  register(options, { origin } = {}) {
    const clientDataJSON = this.clientData('webauthn.create', options.challenge, origin);
    const authData = this.authData(0x01 | 0x04 | 0x40, true); // 有人在場、有驗證身分、帶憑證
    const attestationObject = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return {
      id: this.id, rawId: this.id, type: 'public-key',
      response: { clientDataJSON: b64u(clientDataJSON), attestationObject: b64u(attestationObject), transports: ['internal', 'hybrid'] },
      clientExtensionResults: {}, authenticatorAttachment: 'platform',
    };
  }

  login(options, { origin } = {}) {
    this.counter++;
    const clientDataJSON = this.clientData('webauthn.get', options.challenge, origin);
    const authenticatorData = this.authData(0x01 | 0x04, false);
    const signature = crypto.sign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), this.priv);
    return {
      id: this.id, rawId: this.id, type: 'public-key',
      response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authenticatorData), signature: b64u(signature) },
      clientExtensionResults: {}, authenticatorAttachment: 'platform',
    };
  }
}
