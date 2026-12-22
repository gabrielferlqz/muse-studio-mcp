# muse-studio-mcp

[English](README.md)

Um servidor MCP que deixa o Claude Code pedir **imagem, vídeo e pesquisa na internet ao seu próprio Muse, da Meta**. Você pede ao Claude, o Muse gera e os arquivos caem na pasta do seu projeto.

Funciona com o Muse grátis: sem API paga, sem robô no navegador, sem cookie, e nunca pede o seu login da Meta. O Muse se conecta a ele como conector próprio.

<img src="assets/demo.gif" alt="Vídeo vertical de um robô barista servindo café" width="200">

*Primeiro vídeo pedido por ele: vertical, 10 segundos, com som. Chegou 41 segundos depois de o Muse pegar o pedido.*

> **Estado: início (0.1).** Um ensaio real até agora, no plano grátis, em 22/12/2026: uma imagem (1152x2048, 20 s) e um vídeo (720x1280, 41 s). O resto é coberto por testes automáticos com um Muse simulado. Achou problema? Abra uma issue.

## Como funciona

1. O Claude põe o pedido numa fila no seu computador. Nada é gasto ainda.
2. Você manda o Muse processar a fila. Ele pega um pedido por vez, gera e envia o arquivo original.
3. O Claude recolhe os arquivos em `muse-output/` e vê uma prévia das imagens.

**Você ainda manda uma mensagem ao Muse por lote.** Ele não percebe pedidos novos sozinho, e este projeto não clica por você. Uma mensagem basta para a fila inteira.

Desenho e detalhes: [docs/how-it-works.md](docs/how-it-works.md) (em inglês).

## O que precisa

- [Node.js](https://nodejs.org) 20 ou mais novo
- [Claude Code](https://claude.com/claude-code)
- Conta no [Muse](https://muse.ai) que aceite conector próprio (a grátis aceitou em 22/12/2026)
- [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/), ou outro túnel HTTPS até o seu computador

## Instalar

**1. Baixe**

```sh
git clone https://github.com/gabrielferlqz/muse-studio-mcp.git
cd muse-studio-mcp
npm install
```

**2. Registre no Claude Code** (use o caminho completo)

```sh
claude mcp add muse-studio --scope user -- node /caminho/completo/muse-studio-mcp/bin/muse-studio.mjs
```

**3. Ligue o relay** e deixe a janela aberta

```sh
node bin/muse-studio.mjs up
```

Isso abre um túnel temporário da Cloudflare. Serve para o primeiro teste, mas o endereço pode levar minutos para aparecer, ou nem aparecer, e muda a cada início. Para o dia a dia, use um [endereço fixo](#endereço-fixo).

**4. Conecte o Muse**

Mande ao Muse o texto que o `up` mostra. Quando ele pedir a chave, rode isto em outra janela e cole no **campo seguro do Muse, nunca no chat**:

```sh
node bin/muse-studio.mjs key
```

O Muse deve listar três ferramentas: `next_job`, `complete_job` e `fail_job`.

## Usar

Peça ao Claude, por exemplo:

> Pede ao Muse uma imagem vertical de um robô barista num café brasileiro. Se ficar boa, usa ela como referência em dois vídeos de 10 segundos.

Depois diga ao Muse:

> Processe a fila do Muse Studio: chame next_job, faça o pedido, conclua com complete_job e repita até ele dizer QUEUE EMPTY.

E peça ao Claude para recolher o resultado.

### Ferramentas do Claude

| Ferramenta | O que faz | Opções principais |
|---|---|---|
| `muse_image` | pede imagem, nova ou editada | `prompt`, `ratio`, `count` (1 a 4), `references` |
| `muse_video` | pede um vídeo curto com som | `prompt`, `ratio` (padrão 9:16), `duration` (4 a 30 s, padrão 10), `references` |
| `muse_research` | pede uma pesquisa na internet | `prompt`, `references` |
| `muse_job` | consulta, espera e recolhe um pedido | `id`, `wait_seconds` (até 300) |
| `muse_jobs` | mostra se o relay está ligado e os últimos pedidos | `limit` |
| `muse_cancel` | cancela um pedido não terminado | `id` |

Proporções: 16:9, 9:16, 4:3, 3:4, 1:1, 21:9, 4:5. Referências: até 10 arquivos de imagem, vídeo ou áudio, de até 50 MB cada.

### O que o primeiro ensaio ensinou

- A duração é um pedido, não uma garantia: pedimos 6 segundos e vieram 10.
- O "sem texto" não foi respeitado no fundo da cena. Ponha título e legenda depois, na edição.
- Para manter o mesmo personagem, aprove uma imagem antes e mande como referência em todas as cenas.

## Endereço fixo

Com um domínio na Cloudflare, crie uma vez o túnel com nome:

```sh
cloudflared tunnel login
cloudflared tunnel create muse-studio
cloudflared tunnel route dns muse-studio muse.exemplo.com
```

Depois ligue o relay com ele. O endereço não muda, e o conector do Muse continua valendo:

```sh
node bin/muse-studio.mjs up --url https://muse.exemplo.com --tunnel muse-studio
```

Com outro serviço de túnel, aponte para `http://127.0.0.1:8787` e use só `--url`.

## Comandos

| Comando | O que faz |
|---|---|
| `node bin/muse-studio.mjs` | servidor MCP; o Claude Code liga sozinho |
| `... up [--url URL] [--tunnel NOME] [--port 8787]` | liga o relay e o túnel |
| `... key` | copia a chave do conector (no Linux precisa do `wl-copy` ou `xclip`) |
| `... clean [--days 30]` | apaga da fila os pedidos terminados há mais tempo que isso; os arquivos dos projetos ficam |

## Privacidade e segurança

- O texto do pedido e os arquivos de referência vão para o Muse. Nada mais do projeto é enviado.
- O relay só escuta em `127.0.0.1` e é alcançado pelo seu túnel. O Muse precisa de uma chave aleatória de 256 bits, guardada em `~/.muse-studio/muse.key`. Cada pedido tem o próprio endereço de envio.
- O que chega é conferido pelo conteúdo: só imagem, vídeo e áudio, até 100 MB cada.
- O texto que vem do Muse chega ao Claude marcado como dado não confiável.
- Pedido que parece conter segredo (chave de API, token, chave privada) é recusado.

Limites opcionais em `~/.muse-studio/config.json`:

```json
{ "denyDirs": ["C:/trabalho"], "blocklist": ["nome do cliente"], "inputDirs": ["D:/imagens"] }
```

| Opção | Efeito |
|---|---|
| `denyDirs` | as ferramentas se recusam a funcionar nessas pastas |
| `blocklist` | pedidos com esses termos são recusados |
| `inputDirs` | pastas extras liberadas para referência, além do projeto atual |

É uma rede de proteção, não uma garantia: leia o que você envia. Se a chave vazar, pare o relay, apague `~/.muse-studio/muse.key`, ligue de novo e atualize o conector.

Variáveis de ambiente: `MUSE_STUDIO_HOME` (pasta da fila e das chaves) e `MUSE_STUDIO_OUTPUT_DIR` (padrão `muse-output`).

## Problemas

| Problema | Causa e solução |
|---|---|
| O Muse diz que recebeu **403** | Vem da Cloudflare, não do relay: ela barra o programa `Python-urllib` mesmo com a chave certa. Peça ao Muse para enviar `User-Agent: muse-studio/1.0`. |
| O Muse diz que recebeu **401** | Chave ausente ou errada. Copie de novo com `key` e atualize o conector. |
| O Claude diz que o relay está **OFF** | Ligue com `up` e deixe a janela aberta. |
| O pedido fica em **queued** | Faltou mandar o Muse processar a fila. |
| O endereço do túnel rápido não aparece | A Cloudflare não publicou. Tente de novo ou use um endereço fixo. |

## Limites

- Cada geração gasta a cota do seu Muse. Não achamos número publicado para o plano grátis.
- Uma conta do Muse e um relay por computador. A fila é única para todos os projetos: de um deles o Claude enxerga os pedidos do outro.
- O tipo do arquivo é conferido, não se ele abre. Veja o resultado antes de usar.
- O Muse pode mudar os conectores próprios a qualquer momento.
- Seguir os termos da Meta e responder pelo que publica é com você.

## Desenvolvimento

```sh
npm test
```

Os testes usam um Muse simulado e não gastam cota. Issues e pull requests são bem-vindos, principalmente relatos de uso real em outros planos e sistemas.

## Licença

[MIT](LICENSE). Projeto não oficial, sem ligação com a Meta ou a Anthropic. Muse é um produto da Meta; Claude é um produto da Anthropic.
