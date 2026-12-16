/* ============================================================================
 *  AbelhaCall — página do convidado do AbelhaLive
 *
 *  Fluxo:
 *   0. Convite (explica o que vai acontecer). "Entrar no AbelhaCall" leva ao camarim.
 *   1. Camarim: abre câmera e microfone e mostra a prévia (com medidor de som).
 *   2. "Entrar": conecta no servidor (WebSocket) e pede para entrar na sala.
 *      Se a sala ainda não abriu, tenta de novo sozinho a cada 5 s.
 *   3. Cria a conexão WebRTC com o AbelhaLive (o convidado faz a "oferta").
 *      Envia: câmera + microfone. Recebe: imagem do programa + som sem a própria voz.
 *   4. Fica ouvindo os avisos do produtor: "prepare-se", "AO VIVO", mensagens
 *      e ajuste de qualidade. Envia estatísticas da conexão a cada 2 s.
 *   5. Se a conexão cair, reconecta sozinho.
 * ========================================================================== */
const $ = (id) => document.getElementById(id);
const sala = location.pathname.split('/').filter(Boolean).pop().toUpperCase();
// repórter de rua (PWA em /r/CODIGO) ou convidado (/c/CODIGO): o estúdio sabe quem é quem
const PAPEL = document.body.dataset.papel === 'reporter' ? 'reporter' : 'convidado';

let local = null;          // MediaStream da câmera + microfone
let ws = null;             // conexão com o servidor
let pc = null;             // RTCPeerConnection com o AbelhaLive
let ice = [];              // servidores STUN/TURN (vêm do servidor)
let meuId = null, nome = '';
let frente = PAPEL !== 'reporter', saindo = false, avisoAtual = 'espera';
let telaStream = null;     // compartilhamento de tela (só computador)
let nivelQualidade = 'alta';
let timerQueda = null, timerStats = null;

/** Pílula de estado no topo: "Pronto para entrar", "No camarim", "No estúdio", "AO VIVO"... */
function estado(texto, tipo = '') { const e = $('estado'); e.className = 'pilula ' + tipo; e.querySelector('span').textContent = texto; }

// perfis de qualidade que o produtor pode escolher
const QUALIDADE = {
  alta:  { maxBitrate: PAPEL === 'reporter' ? 4000000 : 2500000, escala: 1 },
  media: { maxBitrate: 1200000, escala: 1.5 },
  baixa: { maxBitrate: 550000, escala: 2 }
};

$('nome').value = localStorage.getItem('abelhalive-nome') || '';
if (navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia && !/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)) $('bTela').classList.remove('oculto');

// ---------------------------------------------------------------------------
//  Câmera e microfone
// ---------------------------------------------------------------------------
const RES = PAPEL === 'reporter' ? [1920, 1080] : [1280, 720];
async function abrirMidia() {
  const camId = $('cam').value, micId = $('mic').value;
  const novo = await navigator.mediaDevices.getUserMedia({
    video: camId
      ? { deviceId: { exact: camId }, width: { ideal: RES[0] }, height: { ideal: RES[1] }, frameRate: { ideal: 30 } }
      : { facingMode: frente ? 'user' : 'environment', width: { ideal: RES[0] }, height: { ideal: RES[1] }, frameRate: { ideal: 30 } },
    audio: { deviceId: micId ? { exact: micId } : undefined, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
  });
  // troca as faixas "a quente" se já estiver conectado (sem derrubar a conexão)
  if (pc) {
    for (const s of pc.getSenders()) {
      if (!s.track) continue;
      if (s.track.kind === 'video' && telaStream) continue; // está mostrando a tela
      const t = novo.getTracks().find((x) => x.kind === s.track.kind);
      if (t) await s.replaceTrack(t);
    }
  }
  if (local) local.getTracks().forEach((t) => t.stop());
  local = novo;
  $('local').srcObject = local;
  if (!telaStream) $('local2').srcObject = local;
  // câmera traseira não fica espelhada
  const espelho = frente ? 'scaleX(-1)' : 'none';
  $('local').style.transform = espelho;
  if (!telaStream) $('local2').style.transform = espelho;
  medirSom();
}

async function listarDispositivos() {
  const d = await navigator.mediaDevices.enumerateDevices();
  const encher = (sel, tipo, rot) => {
    const atual = sel.value;
    sel.innerHTML = d.filter((x) => x.kind === tipo).map((x, i) => `<option value="${x.deviceId}">${(x.label || rot + ' ' + (i + 1)).replace(/</g, '')}</option>`).join('');
    if (atual) sel.value = atual;
  };
  encher($('cam'), 'videoinput', 'Câmera');
  encher($('mic'), 'audioinput', 'Microfone');
}

// medidor de som (para o convidado ver que o microfone está funcionando)
let ctxAudio = null, fonteAudio = null, analisador = null;
function medirSom() {
  try {
    ctxAudio = ctxAudio || new AudioContext();
    if (fonteAudio) fonteAudio.disconnect();
    if (!analisador) {
      analisador = ctxAudio.createAnalyser(); analisador.fftSize = 512;
      const buf = new Float32Array(512);
      const loop = () => {
        analisador.getFloatTimeDomainData(buf);
        let m = 0; for (const v of buf) m = Math.max(m, Math.abs(v));
        $('vu').style.width = Math.min(100, m * 160) + '%';
        requestAnimationFrame(loop);
      };
      loop();
    }
    fonteAudio = ctxAudio.createMediaStreamSource(local); fonteAudio.connect(analisador);
  } catch { /* navegador sem medidor: segue sem ele */ }
}

if ($('nome').value && $('ola')) $('ola').textContent = $('nome').value.split(' ')[0];
// PWA do repórter: guarda o app no celular (funciona como um aplicativo, sempre com o link fixo da emissora)
if (PAPEL === 'reporter' && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
$('bConvite').onclick = async () => {
  if (PAPEL === 'reporter') localStorage.setItem('abelhalive-reporter', '1');
  $('convite').classList.add('oculto'); $('entrada').classList.remove('oculto');
  estado('No camarim', 'atencao');
  window.scrollTo(0, 0);
  if (!navigator.mediaDevices) { $('erro').textContent = 'Abra este link no Chrome, Safari ou Edge (o endereço precisa ser https).'; return; }
  espiar();
  try { await abrirMidia(); await listarDispositivos(); estado('Câmera pronta', 'ok'); }
  catch (e) {
    estado('Permita câmera e microfone', 'atencao');
    $('erro').textContent = e.name === 'NotAllowedError'
      ? 'Permita o acesso à câmera e ao microfone (no cadeado ao lado do endereço) e recarregue a página.'
      : 'Não foi possível abrir a câmera/microfone. Feche outros apps que estejam usando a câmera. (' + e.name + ')';
  }
};
$('cam').onchange = () => abrirMidia().catch(() => {});
$('mic').onchange = () => abrirMidia().catch(() => {});
if (navigator.mediaDevices) navigator.mediaDevices.addEventListener('devicechange', () => listarDispositivos().catch(() => {}));

// ---------------------------------------------------------------------------
//  Entrar na live
// ---------------------------------------------------------------------------
$('entrar').onclick = () => {
  nome = $('nome').value.trim();
  if (!nome) { $('erro').textContent = 'Digite seu nome.'; $('nome').focus(); return; }
  if (!local) { $('erro').textContent = 'Sem câmera/microfone. Permita o acesso e recarregue a página.'; return; }
  localStorage.setItem('abelhalive-nome', nome);
  $('entrar').disabled = true; $('entrar').textContent = 'Chamando o estúdio…'; $('erro').textContent = '';
  estado('Conectando…', 'atencao');
  if (ctxAudio) ctxAudio.resume();
  conectar();
};

/** avisa o estúdio que alguém está no camarim (a produção vê "chegando") antes de entrar de fato */
function espiar() {
  try {
    const w = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
    w.onopen = () => w.send(JSON.stringify({ t: 'espiar', sala, nome: $('nome').value.trim(), papel: PAPEL, dispositivo: dispositivo() }));
    w.onmessage = (e) => receber(JSON.parse(e.data));
    w.onclose = () => { if (ws === w) ws = null; };
    ws = w;
  } catch { /* sem problema: entra do jeito normal */ }
}

function conectar() {
  if (ws && ws.readyState === 1) { ws.onclose = fechou; ws.send(JSON.stringify({ t: 'entrar', sala, nome, papel: PAPEL, dispositivo: dispositivo() })); return; }
  ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
  ws.onopen = () => ws.send(JSON.stringify({ t: 'entrar', sala, nome, papel: PAPEL, dispositivo: dispositivo() }));
  ws.onmessage = (e) => receber(JSON.parse(e.data));
  ws.onclose = fechou;
}
function fechou() {
  if (saindo) return;
  if (meuId) { ws = null; aviso('Conexão com o servidor perdida. Reconectando...'); setTimeout(conectar, 3000); }
}

async function receber(m) {
  if (m.t === 'erro') {
    $('erro').textContent = m.msg;
    if (m.codigo === 'sala-fechada') { estado('Aguardando o estúdio abrir', 'atencao'); ws.onclose = null; ws.close(); setTimeout(conectar, 5000); return; } // tenta de novo sozinho
    estado('Não deu para entrar', 'atencao');
    $('entrar').disabled = false; $('entrar').textContent = 'Entrar no estúdio'; ws.close(); return;
  }
  if (m.t === 'ok') {
    meuId = m.id; ice = m.ice; $('erro').textContent = '';
    $('entrada').classList.add('oculto'); $('sala').classList.remove('oculto');
    document.body.classList.add('em-sala');
    if (PAPEL === 'reporter') $('palco').classList.add('trocado'); // repórter vê o próprio enquadramento grande
    if (PAPEL === 'reporter' || matchMedia('(display-mode: standalone)').matches) oferecerAvisos();
    atualizarSom();
    estado('No estúdio', 'ok');
    document.title = 'AbelhaCall · No estúdio';
    manterTelaLigada();
    aviso('Conectando com o estúdio...');
    ofertar();
  }
  if (m.t === 'reiniciar') ofertar();
  if (m.t === 'sinal' && pc) {
    const d = m.dados;
    try {
      if (d.sdp) await pc.setRemoteDescription(d.sdp);
      else if (d.candidato) await pc.addIceCandidate(d.candidato);
    } catch { /* sinal fora de ordem: ignora */ }
  }
  if (m.t === 'aviso') mostrarAviso(m.aviso, m.segundos);
  if (m.t === 'mensagem') mostrarMensagem(m.texto, m.todos);
  if (m.t === 'participantes') mostrarPessoas(m.lista || [], m.eu);
  if (m.t === 'falando') { produzindoFala = !!m.ligado; $('falando').classList.toggle('oculto', !m.ligado); atualizarSom(); if (m.ligado && navigator.vibrate) navigator.vibrate(80); }
  if (m.t === 'qualidade') { nivelQualidade = m.nivel in QUALIDADE ? m.nivel : 'alta'; aplicarQualidade(); }
  if (m.t === 'fim') { saindo = true; encerrar(m.motivo); }
}

// ---------------------------------------------------------------------------
//  WebRTC
// ---------------------------------------------------------------------------
async function ofertar() {
  if (pc) { pc.onconnectionstatechange = null; pc.close(); }
  pc = new RTCPeerConnection({ iceServers: ice });
  const video = telaStream ? telaStream.getVideoTracks()[0] : local.getVideoTracks()[0];
  pc.addTrack(local.getAudioTracks()[0], local);
  pc.addTrack(video, local);

  const retorno = new MediaStream();
  pc.ontrack = (e) => {
    retorno.addTrack(e.track);
    const v = $('retorno');
    v.srcObject = retorno;
    v.volume = Number($('vol').value);
    v.muted = !querOuvir();
    v.play().catch(() => {});
  };
  pc.onicecandidate = (e) => { if (e.candidate && ws.readyState === 1) ws.send(JSON.stringify({ t: 'sinal', dados: { candidato: e.candidate } })); };
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    clearTimeout(timerQueda);
    if (st === 'connected') {
      aplicarQualidade();
      if (avisoAtual === 'espera') aviso('Conectado! Aguarde o produtor colocar você no ar.');
      iniciarStats();
    }
    // queda: espera 5 s (pode voltar sozinha) e então reconecta do zero
    if (st === 'disconnected') { aviso('Sua conexão oscilou...'); timerQueda = setTimeout(() => { if (pc.connectionState !== 'connected') ofertar(); }, 5000); }
    if (st === 'failed') { aviso('Reconectando...'); setTimeout(ofertar, 1000); }
  };
  const oferta = await pc.createOffer();
  await pc.setLocalDescription(oferta);
  ws.send(JSON.stringify({ t: 'sinal', dados: { sdp: pc.localDescription } }));
}

/** Limita a qualidade enviada conforme o produtor pedir (ou a rede aguentar). */
async function aplicarQualidade() {
  if (!pc) return;
  const q = QUALIDADE[nivelQualidade];
  for (const s of pc.getSenders()) {
    if (!s.track || s.track.kind !== 'video') continue;
    const p = s.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = q.maxBitrate;
    p.encodings[0].scaleResolutionDownBy = q.escala;
    try { await s.setParameters(p); } catch { /* navegador antigo */ }
  }
}

/** A cada 2 s manda para o produtor: atraso (ms), perda (%) e kbps — ele vê a "saúde" do convidado. */
function iniciarStats() {
  clearInterval(timerStats);
  let antBytes = 0, antT = 0;
  timerStats = setInterval(async () => {
    if (!pc || pc.connectionState !== 'connected') return;
    const r = await pc.getStats();
    let rtt = null, perdidos = 0, enviados = 0, bytes = 0, t = 0, relay = false;
    r.forEach((s) => {
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated) {
        if (s.currentRoundTripTime != null) rtt = Math.round(s.currentRoundTripTime * 1000);
        const loc = r.get(s.localCandidateId); if (loc && loc.candidateType === 'relay') relay = true;
      }
      if (s.type === 'outbound-rtp' && s.kind === 'video') { bytes = s.bytesSent; t = s.timestamp; enviados = s.packetsSent || 0; }
      if (s.type === 'remote-inbound-rtp' && s.kind === 'video') perdidos = s.packetsLost || 0;
    });
    const kbps = antT ? Math.round(((bytes - antBytes) * 8) / (t - antT)) : 0;
    antBytes = bytes; antT = t;
    const perda = enviados ? Math.round((perdidos / enviados) * 1000) / 10 : 0;
    desenharRede(rtt, perda);
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'stats', dados: { rtt, perda, kbps, relay, rede: (navigator.connection || {}).effectiveType || null } }));
  }, 2000);
}

function desenharRede(rtt, perda) {
  const barras = rtt === null ? 0 : (rtt < 120 && perda < 2) ? 4 : (rtt < 250 && perda < 5) ? 3 : (rtt < 500 && perda < 10) ? 2 : 1;
  const el = $('rede'); el.dataset.n = barras;
  el.title = `Conexão: ${rtt ?? '?'} ms de atraso · ${perda}% de perda`;
}

// ---------------------------------------------------------------------------
//  Avisos do produtor
// ---------------------------------------------------------------------------
function aviso(t) { $('aviso').textContent = t; }
let timerContagem = null;
function contagem(seg) {
  clearInterval(timerContagem);
  const c = $('contagem');
  if (!seg) { c.classList.add('oculto'); return; }
  let n = seg; c.textContent = n; c.classList.remove('oculto');
  timerContagem = setInterval(() => { n--; if (n <= 0) { clearInterval(timerContagem); c.classList.add('oculto'); return; } c.textContent = n; }, 1000);
}
function mostrarPessoas(lista, eu) {
  const ul = $('pessoas'); ul.innerHTML = '';
  if (!lista.length) { ul.innerHTML = '<li class="vazio">Só você por enquanto</li>'; return; }
  for (const p of lista) {
    const li = document.createElement('li');
    if (p.estado === 'aovivo') li.classList.add('vivo');
    if (p.id === eu) li.classList.add('euMesmo');
    const av = document.createElement('span'); av.className = 'av'; av.textContent = (p.nome || '?').trim().slice(0, 1).toUpperCase();
    const nm = document.createElement('span'); nm.textContent = p.id === eu ? p.nome + ' (você)' : p.nome;
    li.append(av, nm);
    if (p.papel === 'reporter') { const t = document.createElement('span'); t.className = 'tag'; t.textContent = 'REPÓRTER'; li.append(t); }
    const st = document.createElement('span'); st.className = 'st';
    st.textContent = { aovivo: '● no ar', preparar: 'prepare-se', espera: 'esperando' }[p.estado] || 'conectando';
    li.append(st); ul.append(li);
  }
}
function mostrarAviso(a, segundos) {
  const mapa = {
    espera: ['espera', 'Na espera', 'Aguarde, você entra em breve.'],
    preparar: ['preparar', 'PREPARE-SE', 'Você entra no ar em instantes!'],
    aovivo: ['aovivo', '● AO VIVO', 'Você está ao vivo!'],
    'produtor-saiu': ['espera', 'Estúdio desconectado', 'O estúdio caiu por um instante. Fique na página, você volta sozinho.']
  };
  const [classe, texto, frase] = mapa[a] || mapa.espera;
  avisoAtual = mapa[a] ? a : 'espera';
  const s = $('selo'); s.className = 'selo ' + classe; s.textContent = texto;
  aviso(frase);
  document.body.classList.toggle('no-ar', a === 'aovivo');
  if (a === 'aovivo') estado('AO VIVO', 'vivo'); else if (a === 'preparar') estado('Prepare-se', 'atencao'); else estado('No estúdio', 'ok');
  if (a === 'preparar' && navigator.vibrate) navigator.vibrate([200, 100, 200]);
  contagem(a === 'preparar' ? segundos : 0);
  atualizarSom();
}
function mostrarMensagem(texto, todos) {
  // a mensagem aparece grande, por cima do vídeo
  const f = $('faixa-msg');
  f.querySelector('small').textContent = todos ? 'Produção · para todos' : 'Mensagem da produção';
  $('msg-txt').textContent = texto;
  f.classList.remove('oculto'); f.style.animation = 'none'; void f.offsetWidth; f.style.animation = '';
  if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
  clearTimeout(f._t); f._t = setTimeout(() => f.classList.add('oculto'), 12000);
}

// ---------------------------------------------------------------------------
//  Som do programa: começa MUDO. Liga quando a pessoa toca em "Ouvir o programa",
//  quando entra no ar (ou "prepare-se") e enquanto a produção está falando com ela.
// ---------------------------------------------------------------------------
let ouvindo = false, produzindoFala = false;
const querOuvir = () => ouvindo || produzindoFala || avisoAtual === 'aovivo' || avisoAtual === 'preparar';
function atualizarSom() {
  const v = $('retorno'); const q = querOuvir();
  v.muted = !q; if (q) v.play().catch(() => {});
  const b = $('ouvir'); b.classList.toggle('ligado', q);
  b.querySelector('span').textContent = q ? (ouvindo ? 'Ouvindo o programa' : avisoAtual === 'aovivo' ? 'Retorno ligado (no ar)' : 'Retorno ligado') : 'Ouvir o programa';
}

// ---------------------------------------------------------------------------
//  Botões
// ---------------------------------------------------------------------------
$('ouvir').onclick = (e) => { e.stopPropagation(); ouvindo = !ouvindo; atualizarSom(); };
$('vol').oninput = (e) => { $('retorno').volume = Number(e.target.value); };
$('bMic').onclick = () => { const t = local.getAudioTracks()[0]; t.enabled = !t.enabled; $('bMic').classList.toggle('desligado', !t.enabled); };
$('bCam').onclick = () => { const t = local.getVideoTracks()[0]; t.enabled = !t.enabled; $('bCam').classList.toggle('desligado', !t.enabled); };
$('bVirar').onclick = async () => { frente = !frente; $('cam').value = ''; await abrirMidia().catch(() => { frente = !frente; }); };
$('bTela').onclick = async () => {
  const sender = pc && pc.getSenders().find((s) => s.track && s.track.kind === 'video');
  if (telaStream) { // volta para a câmera
    telaStream.getTracks().forEach((t) => t.stop()); telaStream = null;
    if (sender) await sender.replaceTrack(local.getVideoTracks()[0]);
    $('local2').srcObject = local; $('local2').style.transform = frente ? 'scaleX(-1)' : 'none';
    $('bTela').classList.remove('desligado'); return;
  }
  try {
    telaStream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
    const t = telaStream.getVideoTracks()[0];
    t.onended = () => { if (telaStream) $('bTela').click(); };
    if (sender) await sender.replaceTrack(t);
    $('local2').srcObject = telaStream; $('local2').style.transform = 'none'; $('bTela').classList.add('desligado');
  } catch { telaStream = null; }
};
$('bSair').onclick = () => { if (!confirm('Sair do estúdio?')) return; saindo = true; if (ws) ws.close(); encerrar('Você saiu do estúdio.'); };
let mao = false;
$('bMao').onclick = () => {
  mao = !mao; $('bMao').classList.toggle('ligado', mao);
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'mao', levantada: mao }));
  aviso(mao ? 'Mão levantada: a produção foi avisada.' : 'Mão abaixada.');
};
const trocar = () => $('palco').classList.toggle('trocado');
$('bTrocar').onclick = trocar;
document.querySelectorAll('.palco .tela').forEach((t) => t.addEventListener('click', (e) => {
  if (e.target.closest('#ouvir')) return;
  const pequena = getComputedStyle(t).position === 'absolute'; if (pequena) trocar();
}));
// sem zoom ao arrastar/pinçar (o layout não desconfigura)
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('touchmove', (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
let ultimoToque = 0;
document.addEventListener('touchend', (e) => { const ag = Date.now(); if (ag - ultimoToque < 320 && !e.target.closest('input,select,textarea,button')) e.preventDefault(); ultimoToque = ag; }, { passive: false });

// ---------------------------------------------------------------------------
//  Avisos no celular (notificação), principalmente para o app do repórter instalado
// ---------------------------------------------------------------------------
const b64 = (s) => { const p = '='.repeat((4 - (s.length % 4)) % 4); const r = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(r, (c) => c.charCodeAt(0)); };
async function inscreverAvisos(pedir) {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return false;
    if (Notification.permission === 'denied') return false;
    if (Notification.permission !== 'granted') { if (!pedir) return false; if ((await Notification.requestPermission()) !== 'granted') return false; }
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    const chave = await (await fetch('/push/chave')).text();
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(chave) });
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'push', sub: sub.toJSON() }));
    $('notif').classList.add('oculto');
    return true;
  } catch { return false; }
}
function oferecerAvisos() {
  if (!('Notification' in window) || !('PushManager' in window)) return;
  if (Notification.permission === 'granted') { inscreverAvisos(false); return; }
  if (Notification.permission === 'default') $('notif').classList.remove('oculto');
}
$('bNotif').onclick = async () => { const ok = await inscreverAvisos(true); if (!ok) { $('notif').querySelector('span').textContent = 'Avisos bloqueados. Libere nas configurações do celular para este app.'; $('bNotif').classList.add('oculto'); } };

// mantém a tela do celular acesa durante a live
async function manterTelaLigada() {
  try { if ('wakeLock' in navigator) await navigator.wakeLock.request('screen'); } catch { /* sem suporte */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && meuId && !saindo) manterTelaLigada(); });

function dispositivo() {
  const u = navigator.userAgent;
  const so = /Android/.test(u) ? 'Android' : /iPhone|iPad/.test(u) ? 'iPhone/iPad' : /Windows/.test(u) ? 'Windows' : /Mac/.test(u) ? 'Mac' : 'Outro';
  const nav = /Edg\//.test(u) ? 'Edge' : /Chrome\//.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : /Firefox\//.test(u) ? 'Firefox' : 'Navegador';
  return `${so} · ${nav}`;
}

function encerrar(motivo) {
  clearInterval(timerStats);
  if (pc) pc.close();
  if (local) local.getTracks().forEach((t) => t.stop());
  if (telaStream) telaStream.getTracks().forEach((t) => t.stop());
  local = null;
  document.body.innerHTML = '<header class="barra"><div class="marca"><img src="/logo.svg" alt=""><strong><b>Abelha</b><span>Call</span></strong></div></header><main class="fim"><section class="cartao"><img src="/logo.svg" alt=""><h1>Obrigado por participar!</h1><p class="sub" style="color:#9AA1AB;font-size:16px;line-height:1.5"></p></section></main><footer class="pe">AbelhaCall · AbelhaLive · ABELHA SOLUÇÕES</footer>';
  document.querySelector('.sub').textContent = motivo || 'Sua participação terminou.';
}
