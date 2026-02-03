Este é um guia técnico para a configuração e implantação do sistema de automação para Discord, focado em registro de membros e gestão de produtividade (metas e farms).

# Bot de Gestão e Registro para Discord

Este projeto consiste em uma ferramenta automatizada para servidores de Discord, desenvolvida em Node.js, que visa facilitar o processo de integração de novos membros e o acompanhamento de metas semanais de produção. O sistema utiliza persistência de dados em arquivos JSON e fornece uma interface baseada em botões e modais para interações intuitivas.

## Funcionalidades Principais

### 1. Sistema de Registro

Permite que novos usuários se registrem fornecendo nome, ID, telefone e recrutador.

* Atualização automática do apelido (nickname) do usuário no servidor seguindo o padrão definido.
* Atribuição automática de um cargo inicial após o registro.
* Envio de logs detalhados para um canal administrativo de registros.

### 2. Gestão de Metas Semanais

Interface administrativa para controle de produtividade por cargo.

* Criação de metas específicas para diferentes cargos e produtos.
* Edição e exclusão de metas existentes por meio de menus de seleção.
* Geração de relatórios de desempenho e encerramento de ciclos semanais com reset de dados.

### 3. Registro de Farm (Produção)

Sistema para membros reportarem suas entregas de produtos.

* Seleção de produto baseada nos cargos que o usuário possui.
* Feedback imediato sobre o progresso individual em relação à meta estabelecida.
* Registro cronológico de todas as entregas para fins de auditoria.

### 4. Painéis de Monitoramento Estático

O bot mantém painéis de status atualizados em canais específicos.

* Painel de Pendentes: Lista usuários que ainda não atingiram a meta da semana.
* Painel de Concluídos: Lista usuários que já bateram suas metas, com registro de horário da conclusão.

## Tecnologias Utilizadas

* Ambiente de execução: Node.js.
* Biblioteca principal: discord.js v14.
* Gerenciamento de ambiente: dotenv.
* Armazenamento: Sistema de arquivos local (JSON).

## Pré-requisitos

* Node.js instalado (versão 18 ou superior recomendada).
* Token de bot do Discord (obtido através do Portal do Desenvolvedor do Discord).
* Permissões de Administrador para o bot no servidor alvo.

## Configuração do Ambiente

Crie um arquivo chamado `.env` na raiz do projeto e preencha com as seguintes chaves, seguindo o modelo disponível no arquivo `.env.example`:

| Chave | Descrição |
| --- | --- |
| DISCORD_TOKEN | Token de autenticação do bot. |
| ROLE_ID | ID do cargo padrão atribuído após o registro. |
| LOG_CHANNEL | Canal para logs de farm e relatórios. |
| LOG_REGISTRO_CHANNEL | Canal para logs de novos registros de membros. |
| REG_CHANNEL | Canal onde o painel de registro será exibido. |
| META_CHANNEL | Canal para o painel de gerenciamento de metas. |
| FARM_CHANNEL | Canal para o painel de inserção de farm. |
| CONCLUIDA_CHANNEL | Canal para o quadro de metas concluídas. |
| PENDENTE_CHANNEL | Canal para o quadro de metas pendentes. |

## Instalação e Execução

1. Instale as dependências necessárias:

```bash
npm install

```

2. Inicie o bot:

```bash
npm start

```

## Estrutura de Arquivos

* `bot.js`: Arquivo principal contendo a lógica de eventos e interações.
* `data.json`: Armazena o progresso das metas, status dos painéis e configurações semanais.
* `registrations.json`: Base de dados dos membros registrados.
* `discloud.config`: Arquivo de configuração para hospedagem na plataforma Discloud.

## Notas Adicionais

* O sistema realiza um reset automático dos dados de progresso caso detecte uma mudança de semana ao ser iniciado.
* As interações administrativas são restritas a usuários com permissões de Administrador ou Gerenciar Cargos.
