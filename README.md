# Busca de perfis no Bluesky

Página estática, sem servidor e sem build de produção. A aplicação fica no `index.html`;
os outros arquivos são configuração local, testes e preparação segura da publicação.

## Modos de busca

- **quem postou** — perfis que publicaram algo com o termo
- **posts recentes em português** — perfis que publicaram qualquer coisa marcada como português nos últimos X minutos
- **seguidores de** — seguidores de um perfil
- **bio contém** — perfis com o termo na bio
- **sigo, mas não me seguem** — quem você segue e não retribui, com a data em que você seguiu

Filtros comuns a todos: faixa de seguidores, faixa de seguindo, diferença percentual
entre os dois, data inicial do último post e limite de perfis listados. O modo de posts
recentes usa o idioma declarado no próprio post e aceita uma janela positiva em minutos. Dá para seguir
e deixar de seguir na própria lista, individualmente ou em massa.

## Follow automático periódico

O `auto-follow.mjs` procura posts marcados como português nos últimos 60 minutos,
mantém perfis que seguem pelo menos tantas contas quanto têm de seguidores; quem tem
mais seguidores do que seguindo só entra se a diferença for de até 20% (30% na segunda
conta) da quantidade de contas que segue. Cada execução faz no máximo 100 follows. A
própria conta, perfis já seguidos e perfis bloqueados ficam de fora. Entre cada follow há uma pausa aleatória de 10 a 30
segundos para reduzir o risco de limite da API. A busca percorre as páginas até chegar
ao início da janela de 60 minutos, com um teto de segurança de 20 páginas.

Antes de seguir, a automação verifica os rótulos `porn`, `sexual` e `nudity` no perfil
e nos 50 posts recentes. Também rejeita bios e posts com divulgação adulta explícita,
como `NSFW`, `🔞`, nudez e links de plataformas adultas, além de perfis com sinal forte
de outro país. Se a verificação falhar, o perfil não é seguido. O filtro reduz bastante
o risco, mas depende dos rótulos, textos e sinais públicos e, portanto, não garante
detectar conteúdo adulto ainda não rotulado nem determinar toda nacionalidade.

Primeiro rode em simulação, que não segue ninguém:

```bash
npm run auto-follow:dry-run
```

Para efetivar os follows:

```bash
npm run auto-follow
```

Cada execução é registrada localmente em `auto-follow-history.jsonl`, arquivo ignorado
pelo Git. A primeira conta válida do `config.js` é usada. Para escolher outra ou ajustar
os limites, defina `AUTO_FOLLOW_HANDLE`, `AUTO_FOLLOW_WINDOW_MINUTES`,
`AUTO_FOLLOW_RATIO_PCT`, `AUTO_FOLLOW_MAX_FOLLOWS` ou `AUTO_FOLLOW_MAX_PAGES` no
ambiente. Para restringir a descoberta a assuntos específicos, use
`AUTO_FOLLOW_SEARCH_TERMS` com termos separados por vírgula; cada termo é pesquisado
separadamente e os autores duplicados são consolidados.

### Execução na nuvem

O Cloudflare Worker `busca-seguidores-bsky-scheduler` dispara o workflow
`.github/workflows/auto-follow.yml` no minuto 17 de cada hora. O workflow também pode
ser iniciado manualmente. O Worker guarda no cofre do Cloudflare um token do GitHub
restrito a este repositório e à permissão de Actions. O handle e a app password continuam exclusivamente nos Secrets
`BSKY_HANDLE` e `BSKY_APP_PASSWORD` do GitHub. Nenhuma credencial fica no repositório
ou nos arquivos publicados pelo GitHub Pages, e as execuções não podem se sobrepor.

Na mesma execução, `auto-unfollow.mjs` remove no máximo 50 perfis, sempre do follow mais
antigo em direção ao mais recente. Entram três motivos independentes: não seguir a conta
de volta, conteúdo adulto ou sinal forte de que o perfil não é brasileiro. A carência
para reciprocidade pode ser ajustada com `AUTO_UNFOLLOW_GRACE_DAYS`; os dois últimos
motivos continuam valendo imediatamente para quem segue de volta.

A opção `AUTO_UNFOLLOW_CLEAN_STALE_RECORDS` também remove gradualmente registros antigos
de contas apagadas, suspensas ou que já não aparecem como relação ativa no Bluesky. Na
conta principal, a limpeza está habilitada, o filtro de equilíbrio está em 20% e há dez
dias de carência antes do unfollow por falta de reciprocidade.

Também são revisados até 100 perfis por rodada; perfis sem post ou repost nos últimos
365 dias entram na fila com a razão `inactive_1y`.

Como o Bluesky não fornece nacionalidade, a classificação é conservadora: usa sinais
explícitos no perfil, domínio e idioma regional dos posts, como `🇵🇹`, Portugal, `.pt` ou
`pt-PT`. Um sinal brasileiro, como `🇧🇷`, Brasil, `.br` ou `pt-BR`, tem prioridade. Perfis
sem evidência suficiente ficam como desconhecidos e são mantidos. A cada rodada são
revisados até 100 follows ainda não avaliados, começando pelos mais antigos; perfis
mantidos voltam a ser verificados após 30 dias. Esses limites podem ser ajustados com
`AUTO_UNFOLLOW_POLICY_SCAN_LIMIT` e `AUTO_UNFOLLOW_POLICY_REVIEW_DAYS`.

Também é possível incluir na descoberta os seguidores de outros perfis com
`AUTO_FOLLOW_SEED_ACCOUNTS`: a cada rodada lê até 3 páginas de seguidores de um desses
perfis, continuando de onde parou, e só segue quem postou nos últimos 30 dias
(`AUTO_FOLLOW_SEED_PAGES` e `AUTO_FOLLOW_SEED_ACTIVITY_DAYS`). O recurso está desligado
nas duas contas.

O workflow também aceita uma segunda conta isolada por meio dos secrets
`SECONDARY_BSKY_HANDLE` e `SECONDARY_BSKY_APP_PASSWORD`. Ela mantém estado próprio e,
na configuração atual, procura publicações em português sobre filmes, cinema e séries,
com no máximo 30% a mais de seguidores do que de seguindo, e também respeita dez dias
de carência antes do unfollow por falta de reciprocidade e limpa registros antigos de
follow, como a conta principal. Se esses secrets estiverem
ausentes, a segunda rotina é ignorada sem afetar a conta principal.

Se o cache da segunda conta sumir, a rotina dela é interrompida para não seguir de novo
perfis já removidos. Para restaurar, cadastre o estado no secret
`SECONDARY_AUTO_FOLLOW_STATE_GZIP_B64` (gzip + base64, como na conta principal). Só para
começar do zero, defina a variável do repositório `SECONDARY_ALLOW_EMPTY_STATE=true`
por uma execução e remova-a em seguida.

Quando há registros de follow duplicados para a mesma pessoa, todos são removidos na
mesma passagem. O perfil só é contabilizado e gravado no histórico depois que a API
confirma que ele deixou de ser seguido. Um estado persistente no cache do Actions impede
que o follow automático volte a adicionar quem acabou de ser removido e registra o
progresso da revisão. O estado contém somente DIDs, handles, datas e classificações —
nunca tokens ou app passwords. Os logs públicos do Actions mostram somente contagens
agregadas; handles e DIDs processados não são publicados.

## Starter pack e feed "Promoções Brasil"

Dois recursos de divulgação, ambos disparados à mão e em simulação por padrão:

- **Starter pack**: workflow *Criar starter pack no Bluesky* (`starter-pack.mjs`).
  Informe nome, descrição e handles; a própria conta entra primeiro. Marque *Criar de
  verdade* só depois de conferir a simulação.
- **Feed**: o Worker `cloudflare-feed/` responde ao Bluesky com posts recentes em
  português sobre promoções, cupons e frete grátis, sem banco de dados. Publique o Worker
  com `pnpm feed:deploy` e depois rode o workflow *Publicar feed Promoções Brasil*
  (`publish-feed.mjs`) com o endereço `*.workers.dev`; ele confere se o Worker responde
  antes de publicar o registro do feed na conta.
- **Post fixado**: o Bluesky só fixa posts no perfil, não feeds nem starter packs. O
  workflow *Publicar post fixado* (`post-fixado.mjs`) publica um texto, com links
  clicáveis e um registro `at://` embutido (por exemplo o starter pack), e o fixa no
  lugar do anterior.

## Assistente manual para o X

`x-assistente.html` monta uma lista de perfis do X que passam nas regras do
canaltabarato, para você seguir **clicando no próprio X**. Busque um termo, copie a aba
Pessoas do X (Cmd/Ctrl+A, Cmd/Ctrl+C), cole e clique em Filtrar. A página descarta quem
você já segue, conteúdo adulto e perfis que não parecem brasileiros, e mostra os
brasileiros primeiro. A regra dos 20% entre seguidores e seguindo fica para você conferir
ao abrir o perfil, porque o X não mostra esses números na lista. Para ir rápido, aperte `N` para abrir o
próximo perfil no X (sempre na mesma aba) e `P` para pular. Quem você abre ou pula não
volta na próxima busca. A página não acessa o X nem pede senha ou token; abra o arquivo direto
no navegador.

O X proíbe seguir em massa por automação e costuma suspender contas que fazem isso,
por isso esta parte do projeto continua manual de propósito.

## Rodar localmente

Abra o `index.html` no navegador. Para entrar automaticamente:

```bash
cp config.example.js config.js
```

e preencha com uma [app password](https://bsky.app/settings/app-passwords) — nunca a
senha da conta. Sem `config.js`, a página mostra o formulário de login. Os tokens da
sessão ficam no `sessionStorage`: sobrevivem a recargas, mas são apagados ao fechar a aba.

## Publicar online

`config.js` **não pode ir junto**: é texto puro e daria acesso à sua conta a quem
baixasse o arquivo. O `.gitignore` protege commits, mas não protege quando uma pasta é
arrastada manualmente para um serviço de hospedagem.

Gere sempre o pacote público limpo:

```bash
node prepare-publish.mjs
```

O comando recria `dist/` apenas com o `index.html`, o assistente do X
(`x-assistente.html` e `x-assistente.js`) e um `config.js` público vazio.
Confira a mensagem do comando e envie **somente o conteúdo de `dist/`**. Nunca arraste
a pasta inteira do projeto.

Qualquer host de arquivos estáticos serve. Sem git, arraste apenas `dist/` para o
[Netlify Drop](https://app.netlify.com/drop). Com git, GitHub Pages ou Cloudflare Pages
também servem, desde que a raiz publicada seja o pacote limpo. Em todos, use HTTPS,
porque a página recebe a app password diretamente no navegador.

## Testes

```bash
node test-boot.mjs
```

Roda o script real do `index.html` num DOM mínimo, com a rede simulada. Aceita um fuso
como argumento (`node test-boot.mjs Asia/Tokyo`), porque o filtro de data depende disso.

A lógica do assistente do X tem testes próprios: `node test-x-assistente.mjs`. Starter
pack e registro do feed: `node test-starter-pack.mjs`. O workflow *Testes* roda tudo em
branches e PRs.

O agendador do Cloudflare tem testes e checagem de tipos próprios:

```bash
pnpm test:scheduler
pnpm typecheck:scheduler
pnpm test:feed
pnpm typecheck:feed
```

Há também um smoke test opcional em Chromium real:

```bash
npm install
npx playwright install chromium
npm run test:browser
```

As dependências são apenas de desenvolvimento; a pasta publicada continua contendo
somente HTML e o `config.js` público vazio.
