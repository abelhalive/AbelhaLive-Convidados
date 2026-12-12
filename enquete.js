'use strict';
// =============================================================================
//  Enquetes ao vivo — votação pelo celular (QR code na tela)
//
//  O AbelhaLive cria a enquete (com a chave de licença) e mostra na tela um
//  QR code para  https://<servidor>/v/<CÓDIGO>. O público vota pelo celular,
//  sem login. O programa consulta a contagem a cada ~2 s e soma com os votos
//  que chegam pelo chat do YouTube/Twitch ("1", "2", "3"...).
//
//  Rotas:
//    POST /enquete/criar      (X-Licenca)  {pergunta, opcoes:[...]}  -> {codigo, segredo, url}
//    GET  /enquete/resultado?codigo=X&segredo=Y                       -> {votos:[...], total, aberta}
//    POST /enquete/fechar     {codigo, segredo}
//    GET  /v/CÓDIGO           página de votação
//    GET  /v/CÓDIGO/dados     pergunta e opções (para a página)
//    POST /v/CÓDIGO/votar     {opcao, eleitor}
//  Tudo fica em memória e some 24 h depois de criado.
// =============================================================================
const crypto = require('crypto');
const { conferirLicenca } = require('./suporte');

const enquetes = new Map(); // codigo -> { pergunta, opcoes, votos[], eleitores:Set, segredo, criada, aberta, ips:Map }
const VALIDADE = 24 * 3600e3;
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function novoCodigo() {
  for (;;) { let c = ''; const b = crypto.randomBytes(6); for (const x of b) c += ALFABETO[x % ALFABETO.length]; if (!enquetes.has(c)) return c; }
}
setInterval(() => { const agora = Date.now(); for (const [c, e] of enquetes) if (agora - e.criada > VALIDADE) enquetes.delete(c); }, 600e3).unref();

const json = (res, st, o) => { res.writeHead(st, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
const lerJson = (req) => new Promise((ok) => { let t = ''; req.on('data', (b) => { t += b; if (t.length > 32768) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(t || '{}')); } catch { ok({}); } }); req.on('error', () => ok({})); });
const limpar = (t, m) => String(t || '').replace(/[\u0000-\u001F]/g, ' ').trim().slice(0, m);
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function rota(req, res, url) {
  const p = url.pathname;
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  if (p === '/enquete/criar' && req.method === 'POST') {
    const lic = conferirLicenca(req.headers['x-licenca']);
    if (!lic) return json(res, 401, { erro: 'Licença não reconhecida.' });
    const b = await lerJson(req);
    const pergunta = limpar(b.pergunta, 160);
    const opcoes = (Array.isArray(b.opcoes) ? b.opcoes : []).map((o) => limpar(o, 60)).filter(Boolean).slice(0, 6);
    if (!pergunta || opcoes.length < 2) return json(res, 400, { erro: 'Escreva a pergunta e pelo menos 2 opções.' });
    if (enquetes.size > 20000) return json(res, 503, { erro: 'Servidor cheio, tente em instantes.' });
    const codigo = novoCodigo(), segredo = crypto.randomBytes(16).toString('hex');
    enquetes.set(codigo, { pergunta, opcoes, votos: opcoes.map(() => 0), eleitores: new Set(), segredo, criada: Date.now(), aberta: true, ips: new Map() });
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    return json(res, 200, { codigo, segredo, url: `https://${host}/v/${codigo}` });
  }

  if ((p === '/enquete/resultado' && req.method === 'GET') || (p === '/enquete/fechar' && req.method === 'POST')) {
    const q = p.endsWith('fechar') ? await lerJson(req) : { codigo: url.searchParams.get('codigo'), segredo: url.searchParams.get('segredo') };
    const e = enquetes.get(String(q.codigo || '').toUpperCase());
    if (!e || !q.segredo || !crypto.timingSafeEqual(Buffer.from(String(q.segredo).padEnd(32).slice(0, 32)), Buffer.from(e.segredo))) return json(res, 404, { erro: 'Enquete não encontrada.' });
    if (p.endsWith('fechar')) e.aberta = false;
    return json(res, 200, { votos: e.votos, total: e.votos.reduce((a, b) => a + b, 0), aberta: e.aberta });
  }

  const m = /^\/v\/([A-Z0-9]{4,10})(\/dados|\/votar)?\/?$/i.exec(p);
  if (m) {
    const codigo = m[1].toUpperCase(), e = enquetes.get(codigo);
    if (m[2] === '/dados') {
      if (!e) return json(res, 404, { erro: 'Esta enquete terminou ou não existe.' });
      return json(res, 200, { pergunta: e.pergunta, opcoes: e.opcoes, aberta: e.aberta });
    }
    if (m[2] === '/votar' && req.method === 'POST') {
      if (!e) return json(res, 404, { erro: 'Esta enquete terminou.' });
      if (!e.aberta) return json(res, 409, { erro: 'A votação já foi encerrada.' });
      const b = await lerJson(req);
      const op = Number(b.opcao), eleitor = limpar(b.eleitor, 64);
      if (!Number.isInteger(op) || op < 0 || op >= e.opcoes.length || eleitor.length < 8) return json(res, 400, { erro: 'Voto inválido.' });
      if (e.eleitores.has(eleitor)) return json(res, 409, { erro: 'Você já votou nesta enquete.' });
      const nIp = e.ips.get(ip) || 0;
      if (nIp >= 25) return json(res, 429, { erro: 'Muitos votos desta rede.' }); // mesma rede (igreja, escola) pode ter vários celulares
      e.ips.set(ip, nIp + 1); e.eleitores.add(eleitor); e.votos[op]++;
      return json(res, 200, { ok: true });
    }
    // página de votação
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(paginaVoto(codigo, e));
  }
  json(res, 404, { erro: 'Não encontrado' });
}

function paginaVoto(codigo, e) {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${e ? esc(e.pergunta) : 'Enquete'} · AbelhaLive</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#101114;color:#EEF0F4;display:flex;flex-direction:column}
header{padding:18px 20px 6px;display:flex;align-items:center;gap:10px;color:#9AA3B0;font-size:13px}header img{width:28px;height:28px;border-radius:7px}
main{flex:1;padding:8px 20px 28px;max-width:520px;width:100%;margin:0 auto}
h1{font-size:24px;line-height:1.25;margin:10px 0 22px}
button.op{display:block;width:100%;text-align:left;font:inherit;font-size:18px;font-weight:600;color:#EEF0F4;background:#1C1E23;border:2px solid #2C2F36;border-radius:14px;padding:16px 18px;margin:0 0 12px;cursor:pointer;position:relative;overflow:hidden}
button.op:active{transform:scale(.99)}button.op b{color:#FFB321;margin-right:10px}
button.op.minha{border-color:#FFB321;background:#2A2312}
.aviso{margin-top:16px;padding:14px 16px;border-radius:12px;background:#1C1E23;color:#C9CED6;font-size:15px;line-height:1.5}
.ok{background:#14301F;color:#B7F0C8}.erro{background:#3A1519;color:#F7C3CA}
footer{text-align:center;font-size:12px;color:#5F6773;padding:14px}
</style></head><body>
<header><img src="/logo.svg" alt="">Enquete ao vivo</header>
<main id="m">${e ? '' : '<h1>Esta enquete terminou.</h1><p class="aviso">Volte para a live — logo vem outra!</p>'}</main>
<footer>AbelhaLive · Abelha Soluções</footer>
<script>
const codigo=${JSON.stringify(codigo)};
const chave='abelhalive-voto-'+codigo;
let eleitor=localStorage.getItem('abelhalive-eleitor');if(!eleitor){eleitor=(crypto.randomUUID?crypto.randomUUID():String(Math.random()).slice(2)+Date.now());localStorage.setItem('abelhalive-eleitor',eleitor);}
const m=document.getElementById('m');
function aviso(t,c){let a=document.querySelector('.aviso');if(!a){a=document.createElement('p');m.append(a);}a.className='aviso '+(c||'');a.textContent=t;}
fetch('/v/'+codigo+'/dados').then(r=>r.json()).then(d=>{
  if(d.erro)return;
  const h=document.createElement('h1');h.textContent=d.pergunta;m.append(h);
  const ja=localStorage.getItem(chave);
  d.opcoes.forEach((o,i)=>{const b=document.createElement('button');b.className='op'+(ja===String(i)?' minha':'');b.innerHTML='<b>'+(i+1)+'</b>';b.append(o);
    b.onclick=async()=>{if(localStorage.getItem(chave))return aviso('Seu voto já foi contado. Obrigado!','ok');
      b.disabled=true;const r=await fetch('/v/'+codigo+'/votar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({opcao:i,eleitor})}).then(r=>r.json()).catch(()=>({erro:'Sem conexão. Tente de novo.'}));
      b.disabled=false;if(r.ok||/já votou/.test(r.erro||'')){localStorage.setItem(chave,String(i));b.classList.add('minha');aviso('Voto registrado! Acompanhe o resultado na live.','ok');}else aviso(r.erro||'Não deu certo.','erro');};
    m.append(b);});
  if(ja)aviso('Seu voto já foi contado. Obrigado!','ok');else if(!d.aberta)aviso('A votação foi encerrada.');
});
</script></body></html>`;
}

module.exports = { rota };
