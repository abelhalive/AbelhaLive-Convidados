# AbelhaLive — Convidados

Servidor de convidados do [AbelhaLive](https://abelhasolucoes.com.br): a página onde o convidado entra na live pelo navegador
(celular ou computador, sem instalar nada) e a sinalização WebRTC + TURN que conecta o convidado ao estúdio.

O vídeo e o áudio vão direto do convidado para o computador do produtor; este servidor só faz a "apresentação".

- `servidor.js` — página do convidado, sinalização (WebSocket `/ws`) e credenciais temporárias do TURN
- `suporte.js` — ponte do **suporte em tempo real** com a API do CRM da Abelha (rotas `/suporte/*`). O token fica só na variável `ABELHA_TOKEN` deste servidor; o programa se identifica pela chave de licença
- `enquete.js` — **enquetes com QR code**: o programa cria (`/enquete/*`) e o público vota pelo celular em `/v/<código>`
- `public/` — página do convidado
- `docker-compose.hostinger.yml` — instalação no VPS (Traefik + coturn)
- `docker-compose.yml` — instalação em qualquer servidor com Docker

Este repositório é público de propósito: só contém a página que o convidado já abre pelo link.
O programa AbelhaLive, as licenças e o Painel Master ficam no repositório privado.

© 2026 Abelha Soluções — Othon Righetti · CNPJ 50.891.115/0001-91
