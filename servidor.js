'use strict';
/**
 * ============================================================================
 *  AbelhaLive — Servidor de Convidados (sinalização WebRTC)
 * ============================================================================
 *
 *  O que este servidor faz:
 *    1. Entrega a página do convidado  →  https://SEU-DOMINIO/c/CODIGO
 *    2. "Apresenta" o convidado ao AbelhaLive (troca de ofertas WebRTC).
 *    3. Entrega credenciais temporárias do servidor TURN (coturn), para quem
 *       está em 4G ou rede de empresa conseguir conectar.
 *
 *  O que ele NÃO faz:
 *    O vídeo e o áudio NÃO passam por aqui. Eles vão direto do celular do
 *    convidado para o computador do produtor (ponto a ponto). Só quando a rede
 *    bloqueia a conexão direta é que o vídeo passa pelo TURN (coturn).
 *
 *  Variáveis de ambiente (veja docker-compose.yml):
 *    PORTA          porta HTTP interna (padrão 8090)
 *    TURN_HOST      endereço público do TURN (ex.: 179.197.72.12)  — opcional
 *    TURN_PORTA     porta do TURN (padrão 3478)
 *    TURN_SEGREDO   segredo compartilhado com o coturn (static-auth-secret)
 *    MAX_SALAS      limite de salas simultâneas (padrão 500)
 * ============================================================================
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const suporte = require('./suporte');
const enquetes = require('./enquete');
const push = require('./push');

const PORTA = Number(process.env.PORTA || 8090);
const PUB = path.join(__dirname, 'public');
const MAX_SALAS = Number(process.env.MAX_SALAS || 500);
const MAX_CONVIDADOS = 16;

/** Salas abertas: codigo -> { segredo, host (ws do AbelhaLive), convidados: Map(id -> ws), criadaEm } */
const salas = new Map();

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------------------------------------------------------------------------
//  STUN/TURN
//  O TURN usa credenciais que expiram (padrão "TURN REST API" do coturn):
//    usuario = <validade-em-segundos>:<nome>
//    senha   = base64( HMAC-SHA1( TURN_SEGREDO, usuario ) )
//  Assim a senha do TURN nunca fica exposta de forma permanente na página.
// ---------------------------------------------------------------------------
function iceServers(nome = 'abelha') {
  const lista = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  const host = process.env.TURN_HOST, segredo = process.env.TURN_SEGREDO;
  if (host && segredo) {
    const porta = process.env.TURN_PORTA || 3478;
    const usuario = `${Math.floor(Date.now() / 1000) + 12 * 3600}:${String(nome).replace(/[^a-z0-9]/gi, '').slice(0, 20) || 'abelha'}`;
    const senha = crypto.createHmac('sha1', segredo).update(usuario).digest('base64');
    lista.push({
      urls: [`stun:${host}:${porta}`, `turn:${host}:${porta}?transport=udp`, `turn:${host}:${porta}?transport=tcp`],
      username: usuario, credential: senha
    });
  }
  return lista;
}

// ---------------------------------------------------------------------------
//  HTTP: página do convidado e arquivos estáticos
// ---------------------------------------------------------------------------
const ARQUIVOS = new Set(['convidado.js', 'convidado.css', 'logo.svg', 'sw.js', 'icone-192.png', 'icone-512.png', 'atualizacao.json', 'fonts/barlow-latin-500-normal.woff2', 'fonts/barlow-latin-600-normal.woff2', 'fonts/barlow-latin-700-normal.woff2', 'fonts/barlow-condensed-latin-700-normal.woff2']);
const TIPOS = { webmanifest: 'application/manifest+json', html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', json: 'application/json; charset=utf-8', woff2: 'font/woff2' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  // cabeçalhos de segurança básicos
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self)');

  // suporte em tempo real (ponte com o CRM da Abelha) e votação das enquetes
  if (url.pathname.startsWith('/suporte/')) { suporte.rota(req, res, url); return; }
  if (url.pathname.startsWith('/enquete') || url.pathname.startsWith('/v/')) { enquetes.rota(req, res, url); return; }
  if (url.pathname === '/push/chave') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-cache' }); return res.end(push.chavePublica()); }
  if (url.pathname === '/saude') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, salas: salas.size, turn: !!process.env.TURN_SEGREDO, versao: '1.10.5', suporte: !!process.env.ABELHA_TOKEN, push: push.ativo() }));
  }
  let arq = null;
  // PWA do repórter: manifesto com o código da sala (link fixo da emissora)
  const mm = /^\/r\/([A-Z0-9]{4,12})\/manifest\.webmanifest$/i.exec(url.pathname);
  if (mm) {
    const cod = mm[1].toUpperCase();
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(JSON.stringify({ name: 'AbelhaCall Repórter', short_name: 'Repórter', id: '/r/' + cod, start_url: '/r/' + cod, scope: '/', display: 'standalone', orientation: 'any', background_color: '#0C0D0F', theme_color: '#0C0D0F', lang: 'pt-BR',
      description: 'Entrada ao vivo de repórter de rua no AbelhaLive', icons: [{ src: '/icone-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' }, { src: '/icone-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }] }));
  }
  if (/^\/r\/[A-Z0-9]{4,12}\/?$/i.test(url.pathname)) arq = 'reporter.html';
  else if (/^\/c\/[A-Z0-9]{4,12}\/?$/i.test(url.pathname)) arq = 'convidado.html';
  else if (ARQUIVOS.has(url.pathname.slice(1))) arq = url.pathname.slice(1);
  else if (url.pathname === '/') arq = 'inicio.html';
  if (!arq) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Não encontrado'); }
  res.writeHead(200, { 'Content-Type': TIPOS[arq.split('.').pop()], 'Cache-Control': arq.endsWith('.html') || arq === 'sw.js' ? 'no-cache' : 'public, max-age=300', ...(arq === 'sw.js' ? { 'Service-Worker-Allowed': '/' } : {}) });
  fs.createReadStream(path.join(PUB, arq)).on('error', () => res.end()).pipe(res);
});

// ---------------------------------------------------------------------------
//  WebSocket: sinalização
//  Mensagens (campo "t"):
//    produtor → criar, sinal, aviso, mensagem, qualidade, expulsar
//    convidado → entrar, sinal, stats, mao (levantar a mão), chat (falar com a produção)
//    servidor → sala, ok, entrou, saiu, sinal, aviso, mensagem, qualidade, reiniciar, fim, erro
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });
const enviar = (ws, m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
const limparCodigo = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);

wss.on('connection', (ws, req) => {
  ws.vivo = true;
  ws.ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  ws.cota = { inicio: Date.now(), n: 0 };
  ws.on('pong', () => { ws.vivo = true; });

  ws.on('message', (bruto) => {
    // proteção simples contra abuso: no máximo 300 mensagens a cada 10 s por conexão
    const agora = Date.now();
    if (agora - ws.cota.inicio > 10000) ws.cota = { inicio: agora, n: 0 };
    if (++ws.cota.n > 300) return ws.terminate();

    let m; try { m = JSON.parse(bruto); } catch { return; }

    // ---- PRODUTOR (AbelhaLive) abre ou retoma a sala ----
    if (m.t === 'criar') {
      const codigo = limparCodigo(m.sala);
      if (codigo.length < 4 || !m.segredo) return enviar(ws, { t: 'erro', msg: 'Sala inválida' });
      let s = salas.get(codigo);
      if (s && s.segredo !== m.segredo) return enviar(ws, { t: 'erro', msg: 'Este código de sala já está em uso.' });
      if (!s) {
        if (salas.size >= MAX_SALAS) return enviar(ws, { t: 'erro', msg: 'Servidor cheio. Tente em instantes.' });
        s = { segredo: m.segredo, host: null, convidados: new Map(), criadaEm: agora };
        salas.set(codigo, s);
      }
      if (s.host && s.host !== ws) s.host.close(4000, 'outro produtor assumiu');
      s.host = ws; ws.sala = codigo; ws.papel = 'host';
      enviar(ws, { t: 'sala', sala: codigo, ice: iceServers('produtor') });
      log('sala aberta', codigo, ws.ip);
      // convidados que já estavam esperando: avisa o produtor e pede uma nova conexão
      for (const [id, c] of s.convidados) { enviar(ws, { t: 'entrou', id, nome: c.nome, papel: c.tipo, dispositivo: c.dispositivo }); enviar(c, { t: 'reiniciar' }); }
      for (const [id, v] of s.visitantes || []) enviar(ws, { t: 'camarim', id, nome: v.nome, papel: v.tipo });
      return;
    }

    // ---- alguém abriu o link e está no camarim (ainda não entrou): o produtor já fica sabendo ----
    if (m.t === 'espiar') {
      const codigo = limparCodigo(m.sala);
      const s = salas.get(codigo);
      ws.id = ws.id || crypto.randomBytes(6).toString('hex'); ws.sala = codigo; ws.papel = 'visitante';
      ws.nome = String(m.nome || '').replace(/[<>]/g, '').slice(0, 40); ws.tipo = m.papel === 'reporter' ? 'reporter' : 'convidado';
      if (s) { s.visitantes = s.visitantes || new Map(); s.visitantes.set(ws.id, ws); enviar(s.host, { t: 'camarim', id: ws.id, nome: ws.nome, papel: ws.tipo, dispositivo: String(m.dispositivo || '').slice(0, 80) }); }
      return;
    }
    // ---- CONVIDADO entra na sala ----
    if (m.t === 'entrar') {
      const codigo = limparCodigo(m.sala);
      const s = salas.get(codigo);
      if (!s || !s.host) {
        // a sala ainda não foi aberta: a página do convidado tenta de novo sozinha
        return enviar(ws, { t: 'erro', codigo: 'sala-fechada', msg: 'A sala ainda não foi aberta pelo produtor. Fique nesta página: você entra sozinho assim que ela abrir.' });
      }
      if (s.convidados.size >= MAX_CONVIDADOS) return enviar(ws, { t: 'erro', msg: 'A sala está cheia.' });
      if (s.visitantes) s.visitantes.delete(ws.id);
      ws.id = ws.id || crypto.randomBytes(6).toString('hex'); ws.sala = codigo; ws.papel = 'convidado';
      ws.nome = String(m.nome || 'Convidado').replace(/[<>]/g, '').slice(0, 40);
      ws.tipo = m.papel === 'reporter' ? 'reporter' : 'convidado';
      ws.dispositivo = String(m.dispositivo || '').slice(0, 80);
      s.convidados.set(ws.id, ws);
      enviar(ws, { t: 'ok', id: ws.id, ice: iceServers(ws.nome), produtorOnline: true });
      enviar(s.host, { t: 'entrou', id: ws.id, nome: ws.nome, papel: ws.tipo, dispositivo: ws.dispositivo });
      log('convidado entrou', codigo, ws.nome, ws.ip);
      return;
    }

    // ---- daqui para baixo só quem já está numa sala ----
    const s = salas.get(ws.sala); if (!s) return;
    if (m.t === 'sinal') {
      if (ws.papel === 'host') enviar(s.convidados.get(m.para), { t: 'sinal', de: 'host', dados: m.dados });
      else enviar(s.host, { t: 'sinal', de: ws.id, dados: m.dados });
    } else if (m.t === 'stats' && ws.papel === 'convidado') {
      enviar(s.host, { t: 'stats', de: ws.id, dados: m.dados });
    } else if (m.t === 'mao' && ws.papel === 'convidado') {
      // AbelhaCall: o convidado levanta a mão / fala com a produção
      enviar(s.host, { t: 'mao', de: ws.id, levantada: !!m.levantada });
    } else if (m.t === 'push' && ws.papel === 'convidado') {
      if (push.valida(m.sub)) ws.pushSub = m.sub;
    } else if (m.t === 'chat' && ws.papel === 'convidado') {
      const texto = String(m.texto || '').replace(/[<>]/g, '').trim().slice(0, 300);
      if (texto) enviar(s.host, { t: 'chat', de: ws.id, texto });
    } else if (ws.papel === 'host' && m.t === 'participantes') {
      // lista de quem está na sala (nome, no ar/esperando) para todos verem
      const lista = (Array.isArray(m.lista) ? m.lista : []).slice(0, 20).map((x) => ({ id: String(x.id || ''), nome: String(x.nome || '').replace(/[<>]/g, '').slice(0, 40), estado: String(x.estado || '').slice(0, 12), papel: x.papel === 'reporter' ? 'reporter' : 'convidado' }));
      for (const c of s.convidados.values()) enviar(c, { t: 'participantes', lista, eu: c.id });
    } else if (ws.papel === 'host' && ['aviso', 'mensagem', 'qualidade', 'falando'].includes(m.t)) {
      const alvos = m.para === 'todos' ? [...s.convidados.values()] : [s.convidados.get(m.para)];
      for (const alvo of alvos) {
        if (m.t === 'aviso') enviar(alvo, { t: 'aviso', aviso: m.aviso, segundos: Number(m.segundos) || 0 });
        if (m.t === 'mensagem') enviar(alvo, { t: 'mensagem', texto: String(m.texto || '').slice(0, 300), todos: m.para === 'todos' });
        // notificação no celular (aparece só se o app não estiver na frente)
        if (alvo && alvo.pushSub && (m.t === 'mensagem' || (m.t === 'aviso' && ['preparar', 'aovivo'].includes(m.aviso)))) {
          const corpo = m.t === 'mensagem' ? String(m.texto || '').slice(0, 300) : m.aviso === 'preparar' ? 'Prepare-se: você entra no ar em instantes!' : 'Você está AO VIVO!';
          push.enviar(alvo.pushSub, { titulo: m.t === 'mensagem' ? 'Mensagem da produção' : 'AbelhaCall', corpo, tag: m.t, url: alvo.tipo === 'reporter' ? '/r/' + ws.sala : '/c/' + ws.sala }).then((r) => { if (r === 'expirou') alvo.pushSub = null; });
        }
        if (m.t === 'falando') enviar(alvo, { t: 'falando', ligado: !!m.ligado });
        if (m.t === 'qualidade') enviar(alvo, { t: 'qualidade', nivel: m.nivel });
      }
    } else if (m.t === 'expulsar' && ws.papel === 'host') {
      const c = s.convidados.get(m.id);
      if (c) { enviar(c, { t: 'fim', motivo: m.motivo || 'Sua participação foi encerrada.' }); setTimeout(() => c.close(), 300); }
    }
  });

  ws.on('close', () => {
    const s = salas.get(ws.sala); if (!s) return;
    if (ws.papel === 'convidado') { s.convidados.delete(ws.id); enviar(s.host, { t: 'saiu', id: ws.id }); }
    if (ws.papel === 'visitante' && s.visitantes) { s.visitantes.delete(ws.id); enviar(s.host, { t: 'saiu-camarim', id: ws.id }); }
    if (ws.papel === 'host' && s.host === ws) {
      s.host = null;
      for (const c of s.convidados.values()) enviar(c, { t: 'aviso', aviso: 'produtor-saiu' });
      log('produtor saiu', ws.sala);
    }
    if (!s.host && !s.convidados.size && !(s.visitantes && s.visitantes.size)) salas.delete(ws.sala);
  });
});

// a cada 30 s derruba conexões que não respondem (celular que perdeu sinal, por exemplo)
setInterval(() => {
  for (const ws of wss.clients) { if (!ws.vivo) { ws.terminate(); continue; } ws.vivo = false; ws.ping(); }
}, 30000);

server.listen(PORTA, () => { log(`AbelhaLive convidados na porta ${PORTA} · TURN ${process.env.TURN_SEGREDO ? 'ativo (' + process.env.TURN_HOST + ')' : 'desligado'}`); suporte.testar(); });
// desliga com calma quando o Docker pede (atualização do container)
process.on('SIGTERM', () => { log('encerrando'); wss.clients.forEach((c) => c.close(1001)); server.close(() => process.exit(0)); });
