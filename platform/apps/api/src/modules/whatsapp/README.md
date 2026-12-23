# Módulo WhatsApp

- conecta números somente pela Cloud API oficial da Meta;
- testa o token antes de armazená-lo;
- cifra o access token com AES-256-GCM;
- valida `X-Hub-Signature-256` sobre o corpo bruto;
- resolve o tenant pelo `phone_number_id` cadastrado;
- persiste hash e payload do evento com `tenantId`;
- usa chave única e `jobId` para idempotência;
- responde ao webhook rapidamente e envia o processamento à fila.

O worker de mensagens deve sempre carregar o evento pelo par `id + tenantId`, revalidar o estado da conexão e marcar tentativas. Nenhuma resposta ao cliente pode ser enviada diretamente pelo controller do webhook.

O worker executa a IA somente quando a conversa está `OPEN` e sem responsável.
Mensagens recebidas em `WAITING_HUMAN` ou `WITH_HUMAN` são persistidas e
publicadas em tempo real, sem resposta automática.

Sem segredo do aplicativo ou token de verificação da Meta, a API permanece
operacional para os demais módulos e a conexão retorna
`PROVIDER_NOT_CONFIGURED` com a mensagem “Configuração necessária”.

## Candidata V1 de homologação (WhatsApp)

- MVP com um único número e uma única WABA por empresa; conexões múltiplas ou divergentes são bloqueadas sem modificar o segredo existente.
- O vínculo número/WABA exige confirmação pela Meta; é uma condição adicional de conexão, a homologar com o token de teste e a versão Graph efetivamente habilitada.
- Inclua `requestId` UUID no POST de mensagem humana. A UI mantém a mesma chave em retentativa da submissão no mesmo componente; repetir uma operação com a mesma chave não faz outro POST à Meta.
- A reserva persistida `QUEUED` com ID interno determinístico é criada antes do POST. Um retorno sem ID confirmado, timeout ou falha de persistência após envio fica pendente de revisão, não é reenviado automaticamente. `FAILED` é usado para envio bloqueado antes do POST ou retorno de falha do provedor.
- A trava transacional por empresa serializa a decisão final de envio e o atendimento humano, com custo de throughput em um tenant. O contador de tentativas do evento isola workers antigos. O teste local usa um banco simulado, não demonstra a implementação da trava no PostgreSQL real.
- Eventos anteriores à captura de WABA precisam de revisão antes de habilitar o worker; não serão processados automaticamente. Status atrasados não reduzem entrega/leitura confirmadas.
- Sem a IA habilitada/configurada, a mensagem entra na caixa de atendimento e aguarda uma pessoa sem disparar texto automático.
- Não há migração adicional nesta candidata. Nenhum teste real da Meta, Redis, OpenAI ou Neon é autorizado por esta documentação.

## V1.1 em preparação local • BSUID para conversas individuais

A base é a V1 do commit `7eca847`. A V1.1 exige a evolução do modelo de contatos e um novo aceite de integração. O roteiro da V1 inicializa oito SQL e exige nove testes. Ele não cobre este esquema.

- `whatsappUserId` mantém a chave numérica legada. Se só existir um BSUID, ela e `phoneE164` ficam nulas. `whatsappBsuid` preserva os 131 caracteres possíveis, inclusive maiúsculas e minúsculas. A chave é única por empresa. A WABA registrada no vínculo limita o reuso à conexão de origem no modelo atual de uma conexão por empresa.
- O número vem de `from` ou `recipient_id`. `wa_id` pode auxiliar na associação do perfil. A aplicação trata `from_user_id` e `recipient_user_id` como BSUIDs e procura o perfil correspondente em `contacts`. O uso exclusivo de `contacts[].user_id` exige um único contato e evento sem ambiguidade.
- Uma associação precisa de evidência comum. Uma entrada ou recibo positivo pode completar um vínculo. Um contato já identificado por outro código, duas fichas distintas ou um recibo divergente bloqueiam o processamento daquele evento. Sem correspondência comprovada não há fusão por nome. Preserve eventos com falha para avaliação.
- Com um BSUID vinculado, a resposta usa somente `recipient`. O legado usa `to`. Não há nova tentativa automática com outro endereço. O destino é conferido na reserva e no despacho. Eventos de grupo e um identificador parental isolado ficam fora do atendimento individual.
- Mudanças de número ou BSUID geram registro interno. Quando o contato anterior é reconhecido, o envio fica suspenso. Revisão humana e reconciliação dos identificadores são necessárias antes de liberar o vínculo. Não há troca automática de titular.
- Os testes unitários de V1 e V1.1 usam dados fictícios. Eles não autorizam migração, publicação, acesso a integrações externas nem envio de mensagens.

Consulte a [referência da Meta sobre BSUID](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids) e os formatos de [entrada](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/text) e [recibos](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status).
