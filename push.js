'use strict';
// Avisos no celular (Web Push) para o app do repórter/convidado: mensagens da produção e "prepare-se"
// chegam como notificação mesmo com a tela bloqueada. As chaves VAPID são derivadas do TURN_SEGREDO
// (assim não mudam quando o container reinicia e não precisam de variável nova).
const crypto = require('crypto');
let webpush = null;
try { webpush = require('web-push'); } catch { webpush = null; }

const N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
function chaves() {
  const base = process.env.VAPID_SEGREDO || process.env.TURN_SEGREDO || 'abelhalive-push';
  let d = BigInt('0x' + crypto.createHash('sha256').update('abelhacall-vapid:' + base).digest('hex')) % (N - 1n) + 1n;
  const priv = Buffer.from(d.toString(16).padStart(64, '0'), 'hex');
  const ecdh = crypto.createECDH('prime256v1'); ecdh.setPrivateKey(priv);
  const url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { publica: url(ecdh.getPublicKey()), privada: url(priv) };
}
const K = chaves();
if (webpush) webpush.setVapidDetails('mailto:contato@abelhasolucoes.com.br', K.publica, K.privada);

function valida(sub) {
  return sub && typeof sub.endpoint === 'string' && /^https:\/\//.test(sub.endpoint) && sub.endpoint.length < 1000 && sub.keys && typeof sub.keys.p256dh === 'string' && typeof sub.keys.auth === 'string';
}

async function enviar(sub, dados) {
  if (!webpush || !valida(sub)) return false;
  try { await webpush.sendNotification(sub, JSON.stringify(dados), { TTL: 120, urgency: 'high' }); return true; }
  catch (e) { return e.statusCode === 404 || e.statusCode === 410 ? 'expirou' : false; }
}

module.exports = { chavePublica: () => K.publica, valida, enviar, ativo: () => !!webpush };
