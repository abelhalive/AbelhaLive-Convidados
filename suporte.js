'use strict';
// =============================================================================
//  Suporte em tempo real — ponte entre o AbelhaLive e o CRM da Abelha Soluções
//
//  O token da API (ABELHA_TOKEN) fica SÓ aqui no servidor, numa variável de
//  ambiente. O programa nunca vê o token: ele fala com estas rotas mandando a
//  própria chave de licença (cabeçalho X-Licenca), que é conferida pela
//  assinatura Ed25519. Cada licença só enxerga as próprias conversas
//  (external_id = "abelhalive-<id da licença>").
//
//  Rotas (JSON):
//    GET  /suporte/estado                       conversa aberta desta licença (ou null)
//    POST /suporte/abrir        {nome, telefone, mensagem}
//    GET  /suporte/mensagens?conversa=ID&depois=N   mensagens novas + status
//    POST /suporte/mensagens?conversa=ID  {texto, responder}
//    POST /suporte/arquivo?conversa=ID&nome=...&tipo=...&kind=audio   (corpo = bytes do arquivo, até 16 MB)
//    POST /suporte/finalizar    {conversa}
//
//  Variáveis: ABELHA_TOKEN (obrigatória), ABELHA_API (padrão https://abelhasolucoes.com.br/api/v1)
// =============================================================================
const crypto = require('crypto');

const API = (process.env.ABELHA_API || 'https://abelhasolucoes.com.br/api/v1').replace(/\/+$/, '');
const TOKEN = process.env.ABELHA_TOKEN || '';
const PRODUTO = 'Abelha Live';
const MAX_ARQUIVO = 16 * 1024 * 1024;

// chave PÚBLICA das licenças (a mesma que vai dentro do programa — pode ficar no código)
const CHAVE_PUBLICA = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAeId8hKEcz7mD12BmNBfLHNhRknXNoQ7iYS497O0oEks=\n-----END PUBLIC KEY-----\n';

const log = (...a) => console.log(new Date().toISOString(), '[suporte]', ...a);

// ---------------------------------------------------------------------------
//  Licença
// ---------------------------------------------------------------------------
const deB64url = (t) => Buffer.from(String(t).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const licencas = new Map(); // chave -> { dados, em }
function conferirLicenca(chave) {
  const k = String(chave || '').replace(/\s+/g, '');
  if (!k.startsWith('ABLV-') || k.length > 4000) return null;
  const c = licencas.get(k);
  if (c && Date.now() - c.em < 10 * 60e3) return c.dados;
  try {
    const [corpo, ass] = k.slice(5).split('.');
    const bruto = deB64url(corpo);
    if (!crypto.verify(null, bruto, crypto.createPublicKey(CHAVE_PUBLICA), deB64url(ass))) return null;
    const dados = JSON.parse(bruto.toString('utf8'));
    if (!dados || !dados.id) return null;
    if (licencas.size > 5000) licencas.clear();
    licencas.set(k, { dados, em: Date.now() });
    return dados;
  } catch { return null; }
}
const idExterno = (dados) => 'abelhalive-' + String(dados.id).replace(/[^\w-]/g, '').slice(0, 60);

// ---------------------------------------------------------------------------
//  Limite de uso por licença (consulta a cada ~3 s cabe com folga)
// ---------------------------------------------------------------------------
const cotas = new Map();
function dentroDaCota(id) {
  const agora = Date.now();
  let c = cotas.get(id);
  if (!c || agora - c.inicio > 60e3) { c = { inicio: agora, n: 0 }; cotas.set(id, c); }
  c.n++;
  if (cotas.size > 10000) cotas.clear();
  return c.n <= 90;
}

// ---------------------------------------------------------------------------
//  Chamadas à API da Abelha
// ---------------------------------------------------------------------------
async function api(metodo, caminho, corpo, extraCab = {}) {
  // alguns servidores (Apache/PHP) descartam o Authorization: o X-Api-Key vai junto
  const cab = { Authorization: 'Bearer ' + TOKEN, 'X-Api-Key': TOKEN, Accept: 'application/json', ...extraCab };
  let body;
  if (corpo instanceof FormData) body = corpo;
  else if (corpo !== undefined) { body = JSON.stringify(corpo); cab['Content-Type'] = 'application/json'; }
  const r = await fetch(API + caminho, { method: metodo, headers: cab, body, signal: AbortSignal.timeout(25000) });
  const txt = await r.text();
  let j = null; try { j = txt ? JSON.parse(txt) : {}; } catch { j = { bruto: txt.slice(0, 300) }; }
  if (!r.ok) {
    const msg = (j && (j.message || j.error || (j.errors && JSON.stringify(j.errors)))) || `HTTP ${r.status}`;
    const e = new Error(String(msg)); e.status = r.status; throw e;
  }
  return j;
}
/** A API pode devolver { data: ... } ou o objeto direto. */
const dado = (j) => (j && typeof j === 'object' && 'data' in j ? j.data : j);
const lista = (j) => { const d = dado(j); if (Array.isArray(d)) return d; for (const k of ['conversations', 'messages', 'items', 'results']) if (j && Array.isArray(j[k])) return j[k]; return []; };

function normConversa(c) {
  if (!c) return null;
  return {
    id: c.id, status: c.status || 'aberta', setor: c.setor || 'suporte',
    agente: c.agent_name || (c.agent && (c.agent.name || c.agent.nome)) || c.atendente || null,
    externo: c.external_id || null, criada: c.created_at || null, atualizada: c.updated_at || null
  };
}
function normMensagem(m) {
  const f = m.file || m.arquivo || null;
  return {
    id: m.id, de: m.sender || m.remetente || 'agente', tipo: m.kind || m.tipo || (f ? 'document' : 'text'),
    texto: m.body ?? m.text ?? m.texto ?? '', agente: m.agent_name || null,
    arquivo: f ? { url: f.url || f.link || null, nome: f.name || f.filename || f.original_name || 'arquivo', mime: f.mime || f.mime_type || f.type || '', tamanho: f.size || null } : null,
    resposta: m.reply_to ? { id: m.reply_to.id, texto: m.reply_to.body ?? m.reply_to.text ?? '', de: m.reply_to.sender || '' } : null,
    em: m.created_at || m.criada_em || null
  };
}

// dono de cada conversa (para uma licença não ler a conversa de outra)
const donos = new Map(); // id da conversa -> external_id
const detalhes = new Map(); // id -> { conversa, em }
async function conversaDaLicenca(idConversa, externo) {
  const id = Number(idConversa);
  if (!Number.isInteger(id) || id <= 0) { const e = new Error('Conversa inválida'); e.status = 400; throw e; }
  const d = detalhes.get(id);
  if (d && Date.now() - d.em < 8000) { if (d.conversa.externo !== externo) throw Object.assign(new Error('Conversa não encontrada'), { status: 404 }); return d.conversa; }
  const c = normConversa(dado(await api('GET', `/conversations/${id}`)));
  if (!c || (c.externo && c.externo !== externo) || (!c.externo && donos.get(id) !== externo)) throw Object.assign(new Error('Conversa não encontrada'), { status: 404 });
  if (!c.externo) c.externo = externo;
  detalhes.set(id, { conversa: c, em: Date.now() });
  if (detalhes.size > 5000) detalhes.clear();
  return c;
}

// ---------------------------------------------------------------------------
//  HTTP
// ---------------------------------------------------------------------------
function responder(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function lerCorpo(req, max) {
  return new Promise((ok, falha) => {
    const partes = []; let n = 0;
    req.on('data', (b) => { n += b.length; if (n > max) { falha(Object.assign(new Error('Arquivo grande demais (máximo 16 MB).'), { status: 413 })); req.destroy(); } else partes.push(b); });
    req.on('end', () => ok(Buffer.concat(partes)));
    req.on('error', falha);
  });
}
const lerJson = async (req) => { const b = await lerCorpo(req, 64 * 1024); try { return JSON.parse(b.toString('utf8') || '{}'); } catch { throw Object.assign(new Error('JSON inválido'), { status: 400 }); } };
const limpar = (t, max) => String(t || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);

/** Trata as rotas /suporte/*. Devolve true se tratou. */
async function rota(req, res, url) {
  if (!url.pathname.startsWith('/suporte/')) return false;
  try {
    if (!TOKEN) return responder(res, 503, { erro: 'O suporte ainda não foi configurado no servidor.' }), true;
    const lic = conferirLicenca(req.headers['x-licenca']);
    if (!lic) return responder(res, 401, { erro: 'Licença não reconhecida. Ative o AbelhaLive para falar com o suporte.' }), true;
    const externo = idExterno(lic);
    if (!dentroDaCota(externo)) return responder(res, 429, { erro: 'Muitos pedidos seguidos. Espere alguns segundos.' }), true;
    const r = url.pathname.slice('/suporte/'.length);

    if (r === 'estado' && req.method === 'GET') {
      const j = await api('GET', `/conversations?external_id=${encodeURIComponent(externo)}&status=abertas&per_page=1`);
      const c = normConversa(lista(j)[0]);
      if (c) { donos.set(Number(c.id), externo); c.externo = c.externo || externo; }
      return responder(res, 200, { conversa: c, cliente: lic.cli || '' }), true;
    }

    if (r === 'abrir' && req.method === 'POST') {
      const b = await lerJson(req);
      const nome = limpar(b.nome || lic.cli, 120), telefone = limpar(b.telefone, 30).replace(/[^\d+]/g, ''), mensagem = limpar(b.mensagem, 4000);
      if (!nome) return responder(res, 400, { erro: 'Informe o seu nome.' }), true;
      if (telefone.replace(/\D/g, '').length < 10) return responder(res, 400, { erro: 'Informe um WhatsApp com DDD.' }), true;
      if (!mensagem) return responder(res, 400, { erro: 'Escreva como podemos ajudar.' }), true;
      const j = await api('POST', '/conversations', { nome, telefone, setor: 'suporte', produto: PRODUTO, canal: 'app', external_id: externo, mensagem });
      const d = dado(j);
      const c = normConversa(d && d.conversation ? d.conversation : d);
      if (c && c.id) { donos.set(Number(c.id), externo); c.externo = externo; detalhes.delete(Number(c.id)); }
      log('conversa aberta', c && c.id, externo);
      return responder(res, 200, { conversa: c }), true;
    }

    if (r === 'mensagens' && req.method === 'GET') {
      const c = await conversaDaLicenca(url.searchParams.get('conversa'), externo);
      const depois = Math.max(0, Number(url.searchParams.get('depois')) || 0);
      const j = await api('GET', `/conversations/${c.id}/messages?after_id=${depois}`);
      return responder(res, 200, { conversa: c, mensagens: lista(j).map(normMensagem) }), true;
    }

    if (r === 'mensagens' && req.method === 'POST') {
      const c = await conversaDaLicenca(url.searchParams.get('conversa'), externo);
      const b = await lerJson(req);
      const texto = limpar(b.texto, 4000); if (!texto) return responder(res, 400, { erro: 'Mensagem vazia.' }), true;
      const corpo = { text: texto, sender: 'cliente' };
      if (Number(b.responder) > 0) corpo.reply_to_id = Number(b.responder);
      const j = await api('POST', `/conversations/${c.id}/messages`, corpo);
      detalhes.delete(Number(c.id));
      return responder(res, 200, { mensagem: normMensagem(dado(j) || {}) }), true;
    }

    if (r === 'arquivo' && req.method === 'POST') {
      const c = await conversaDaLicenca(url.searchParams.get('conversa'), externo);
      const bytes = await lerCorpo(req, MAX_ARQUIVO);
      if (!bytes.length) return responder(res, 400, { erro: 'Arquivo vazio.' }), true;
      const nome = limpar(url.searchParams.get('nome'), 120).replace(/[\\/]/g, '_') || 'arquivo';
      const tipo = limpar(url.searchParams.get('tipo'), 100) || 'application/octet-stream';
      const fd = new FormData();
      fd.append('file', new Blob([bytes], { type: tipo }), nome);
      fd.append('sender', 'cliente');
      if (url.searchParams.get('kind') === 'audio') fd.append('kind', 'audio');
      const legenda = limpar(url.searchParams.get('texto'), 1000); if (legenda) fd.append('text', legenda);
      const j = await api('POST', `/conversations/${c.id}/messages`, fd);
      detalhes.delete(Number(c.id));
      return responder(res, 200, { mensagem: normMensagem(dado(j) || {}) }), true;
    }

    if (r === 'finalizar' && req.method === 'POST') {
      const b = await lerJson(req);
      const c = await conversaDaLicenca(b.conversa, externo);
      await api('PATCH', `/conversations/${c.id}/status`, { status: 'finalizada' });
      detalhes.delete(Number(c.id));
      return responder(res, 200, { ok: true }), true;
    }

    return responder(res, 404, { erro: 'Rota de suporte não encontrada.' }), true;
  } catch (e) {
    const st = e.status && e.status >= 400 && e.status < 600 ? (e.status === 401 || e.status === 403 ? 502 : e.status) : 502;
    if (st >= 500) log('erro', url.pathname, e.status || '', e.message);
    return responder(res, st, { erro: st === 502 ? 'O atendimento está indisponível agora. Tente de novo em instantes.' : e.message }), true;
  }
}

/** Ao iniciar: confere o token (só registra no log se funcionou — nunca o token). */
async function testar() {
  if (!TOKEN) return log('ABELHA_TOKEN não definido — suporte desligado');
  try { await api('GET', '/ping'); log('API da Abelha: conectada'); } catch (e) { log('API da Abelha: falhou', e.status || '', e.message); }
}

module.exports = { rota, testar, conferirLicenca };
