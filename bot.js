require('dotenv').config();

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  ModalBuilder,
  Partials,
  PermissionsBitField,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle
} = require('discord.js');
const fs = require('fs');
const path = require('path');

// -------------------------------
// Storage
// -------------------------------
const DATA_PATH = path.join(__dirname, 'data.json');
const DEFAULT_STATE = {
  semana: new Date().toISOString().slice(0, 10),
  objetivos: {},            // { [roleId]: { [product]: number } }
  progresso: {},            // { [userId]: { roles: { [roleId]: { [product]: number } } } }
  registros: {},            // legacy user registrations
  panelMessages: {}         // { register|meta|farm: messageId }
};

function loadData() {
  try {
    if (!fs.existsSync(DATA_PATH)) {
      fs.writeFileSync(DATA_PATH, JSON.stringify(DEFAULT_STATE, null, 2));
      return { ...DEFAULT_STATE };
    }
    const raw = fs.readFileSync(DATA_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_STATE,
      ...parsed,
      objetivos: parsed.objetivos || {},
      progresso: parsed.progresso || {},
      registros: parsed.registros || {},
      panelMessages: parsed.panelMessages || {}
    };
  } catch (error) {
    console.error('[DATA] Failed to load data.json', error);
    return { ...DEFAULT_STATE };
  }
}

let data = loadData();
function saveData() {
  fs.writeFileSync(DATA_PATH, JSON.stringify(data, null, 2));
}

// -------------------------------
// Env & Client
// -------------------------------
const requiredEnv = [
  'DISCORD_TOKEN',
  'ROLE_ID',
  'LOG_CHANNEL',
  'LOG_REGISTRO_CHANNEL',
  'REG_CHANNEL',
  'META_CHANNEL',
  'FARM_CHANNEL',
  'CONCLUIDA_CHANNEL',
  'PENDENTE_CHANNEL'
];
for (const key of requiredEnv) {
  if (!process.env[key]) console.warn(`[ENV] Missing value for ${key}.`);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages
  ],
  partials: [Partials.Channel, Partials.Message, Partials.GuildMember]
});

// -------------------------------
// Helpers
// -------------------------------
const ADMIN_PERMISSIONS = new PermissionsBitField([
  PermissionsBitField.Flags.Administrator,
  PermissionsBitField.Flags.ManageGuild,
  PermissionsBitField.Flags.ManageRoles
]);

const adminSessions = new Map();
const farmSessions = new Map();
const SESSION_TTL_MS = 5 * 60 * 1000;

function touchSession(map, userId, payload) {
  const entry = { ...(map.get(userId) || {}), ...payload, expiresAt: Date.now() + SESSION_TTL_MS };
  map.set(userId, entry);
  const timer = setTimeout(() => {
    const current = map.get(userId);
    if (current && current.expiresAt <= Date.now()) map.delete(userId);
  }, SESSION_TTL_MS + 1000);
  if (typeof timer.unref === 'function') timer.unref();
}

function ensureMemberEntry(userId) {
  if (!data.progresso[userId]) data.progresso[userId] = { roles: {} };
  if (!data.progresso[userId].roles) data.progresso[userId].roles = {};
}

function canManageMetas(member) {
  if (!member) return false;
  if (member.permissions.has(PermissionsBitField.Flags.Administrator)) return true;
  return member.permissions.any(ADMIN_PERMISSIONS);
}

function formatCurrency(value) {
  return Number(value).toLocaleString('pt-BR');
}

function getRoleOptions(guild) {
  return guild.roles.cache
    .filter((role) => role.id !== guild.id && !role.managed)
    .sort((a, b) => b.position - a.position)
    .map((role) => ({ label: role.name.substring(0, 100), value: role.id }))
    .slice(0, 25);
}

function getConfiguredRoleOptions(guild) {
  return Object.keys(data.objetivos)
    .map((roleId) => {
      const role = guild.roles.cache.get(roleId);
      if (!role) return null;
      return { label: role.name.substring(0, 100), value: roleId };
    })
    .filter(Boolean)
    .slice(0, 25);
}

function getAvailableProductsForMember(member) {
  const options = [];
  for (const [roleId, goals] of Object.entries(data.objetivos)) {
    if (!member.roles.cache.has(roleId)) continue;
    const roleName = member.guild.roles.cache.get(roleId)?.name || 'Cargo';
    for (const [product, target] of Object.entries(goals)) {
      options.push({
        label: `${product} (${roleName})`.substring(0, 100),
        description: `Meta: ${formatCurrency(target)}`.substring(0, 100),
        value: `${roleId}::${product}`
      });
    }
  }
  return options.slice(0, 25);
}

function sumProgress(userId, roleId, product) {
  const userEntry = data.progresso[userId];
  if (!userEntry) return 0;
  const roleEntry = userEntry.roles?.[roleId];
  if (!roleEntry) return 0;
  return roleEntry[product] || 0;
}

function evaluateMemberProgress(member) {
  const result = { isComplete: true, missing: [] };
  const userId = member.id;
  for (const [roleId, goals] of Object.entries(data.objetivos)) {
    if (!member.roles.cache.has(roleId)) continue;
    const roleName = member.guild.roles.cache.get(roleId)?.name || 'Cargo';
    for (const [product, target] of Object.entries(goals)) {
      const delivered = sumProgress(userId, roleId, product);
      const remaining = target - delivered;
      if (remaining > 0) {
        result.isComplete = false;
        result.missing.push({ roleId, roleName, product, remaining });
      }
    }
  }
  return result;
}

// Build panels
function buildRegistrationEmbed() {
  return new EmbedBuilder()
    .setTitle('📥 Registro de Set')
    .setDescription([
      'Clique em **📥 Solicitar Set** para preencher seus dados.',
      'O registro é enviado de forma privada.',
      'Após o envio, seu cargo será atualizado automaticamente.'
    ].join('\n'))
    .setColor(0x5865f2);
}
function buildRegistrationComponents() {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('register_open').setLabel('📥 Solicitar Set').setStyle(ButtonStyle.Primary)
    )
  ];
}

function buildMetaPanelEmbed() {
  return new EmbedBuilder()
    .setTitle('🎯 Painel de Metas Semanais')
    .setDescription([
      'Gerencie metas por **cargo** e **produto**.',
      'Crie/edite para **múltiplos cargos** e **múltiplos produtos** de uma vez.',
      'Use **🏁 Fechar Meta** para emitir o relatório final e resetar a semana.'
    ].join('\n'))
    .setColor(0xf1c40f);
}
function buildMetaPanelComponents() {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('meta_create').setLabel('📥 Criar Meta').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('meta_edit').setLabel('✏️ Editar Meta').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('meta_delete').setLabel('❌ Excluir Meta').setStyle(ButtonStyle.Danger)
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('meta_report').setLabel('📊 Relatório Atual').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('meta_finalize').setLabel('🏁 Fechar Meta').setStyle(ButtonStyle.Secondary)
    )
  ];
}

function buildFarmPanelEmbed() {
  return new EmbedBuilder()
    .setTitle('🚜 Registro de Farm')
    .setDescription([
      'Clique em **📥 Inserir Farm** para registrar sua entrega.',
      'Selecione o produto do seu cargo e informe a quantidade.',
      'Você receberá um feedback automático sobre o progresso.'
    ].join('\n'))
    .setColor(0x2ecc71);
}
function buildFarmPanelComponents() {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('farm_open').setLabel('📥 Inserir Farm').setStyle(ButtonStyle.Primary)
    )
  ];
}

async function ensurePanelMessage(channelId, panelKey, embedBuilder, componentBuilders) {
  if (!channelId) return;
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel || !channel.isTextBased()) return;
    const payload = { embeds: [embedBuilder()], components: componentBuilders() };
    const storedId = data.panelMessages[panelKey];
    if (storedId) {
      try {
        const message = await channel.messages.fetch(storedId);
        if (message.author.id === client.user.id) {
          await message.edit(payload);
          return;
        }
      } catch {}
    }
    const sent = await channel.send(payload);
    data.panelMessages[panelKey] = sent.id;
    saveData();
  } catch (error) {
    console.error(`[PANEL] Failed to ensure panel ${panelKey}`, error);
  }
}

// Logging
async function logFarm(member, roleId, product, amount, total, completed) {
  const logChannelId = process.env.LOG_CHANNEL;
  if (!logChannelId) return;
  const channel = await client.channels.fetch(logChannelId).catch(() => null);
  if (!channel?.isTextBased()) return;
  const embed = new EmbedBuilder()
    .setTitle('📥 Registro de Farm')
    .addFields(
      { name: '👤 Player', value: member.displayName, inline: true },
      { name: 'Cargo', value: `<@&${roleId}>`, inline: true },
      { name: 'Produto', value: product, inline: true },
      { name: 'Valor entregue', value: formatCurrency(amount), inline: true },
      { name: 'Total acumulado', value: formatCurrency(total), inline: true },
      { name: 'Status', value: completed ? 'Meta batida' : 'Em progresso', inline: true }
    )
    .setColor(completed ? 0x2ecc71 : 0xe67e22)
    .setTimestamp();
  await channel.send({ embeds: [embed] }).catch(() => null);
}

async function logRegistration(member, payload) {
  const logChannelId = process.env.LOG_REGISTRO_CHANNEL;
  if (!logChannelId) return;
  const channel = await client.channels.fetch(logChannelId).catch(() => null);
  if (!channel?.isTextBased()) return;
  const embed = new EmbedBuilder()
    .setTitle('📋 Novo Registro de Set')
    .addFields(
      { name: '👤 Usuário', value: `<@${member.id}>`, inline: true },
      { name: 'Nome', value: payload.fullName, inline: true },
      { name: 'ID', value: payload.playerId, inline: true },
      { name: 'Telefone', value: payload.phone, inline: true },
      { name: 'Recrutador', value: payload.recruiter, inline: true }
    )
    .setColor(0x3498db)
    .setTimestamp();
  await channel.send({ embeds: [embed] }).catch(() => null);
}

// -------------------------------
// Bot lifecycle
// -------------------------------
client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}`);
  await ensurePanelMessage(process.env.REG_CHANNEL, 'register', buildRegistrationEmbed, buildRegistrationComponents);
  await ensurePanelMessage(process.env.META_CHANNEL, 'meta', buildMetaPanelEmbed, buildMetaPanelComponents);
  await ensurePanelMessage(process.env.FARM_CHANNEL, 'farm', buildFarmPanelEmbed, buildFarmPanelComponents);
});

// -------------------------------
// Interactions
// -------------------------------
client.on('interactionCreate', async (interaction) => {
  try {
    // ---------- Buttons
    if (interaction.isButton()) {
      // Registration
      if (interaction.customId === 'register_open') {
        const modal = new ModalBuilder()
          .setCustomId('register_modal')
          .setTitle('Registro de Set')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId('fullName').setLabel('Nome e Sobrenome').setStyle(TextInputStyle.Short).setMaxLength(100).setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId('playerId').setLabel('ID').setStyle(TextInputStyle.Short).setMaxLength(50).setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId('phone').setLabel('Telefone').setStyle(TextInputStyle.Short).setMaxLength(50).setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId('recruiter').setLabel('Recrutador').setStyle(TextInputStyle.Short).setMaxLength(100).setRequired(true)
            )
          );
        await interaction.showModal(modal);
        return;
      }

      // Create meta (multi-role & multi-product)
      if (interaction.customId === 'meta_create') {
        if (!canManageMetas(interaction.member)) {
          await interaction.reply({ content: 'Você não tem permissão para gerenciar metas.', ephemeral: true });
          return;
        }
        const roleOptions = getRoleOptions(interaction.guild);
        if (!roleOptions.length) {
          await interaction.reply({ content: 'Nenhum cargo disponível para criar metas.', ephemeral: true });
          return;
        }
        const roleSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_create_roles')
          .setPlaceholder('Selecione um ou mais cargos alvo')
          .addOptions(roleOptions)
          .setMinValues(1)
          .setMaxValues(Math.min(roleOptions.length, 25));
        touchSession(adminSessions, interaction.user.id, { action: 'create' });
        await interaction.reply({
          content: 'Selecione todos os cargos que receberão a mesma meta. Depois informe os produtos e o valor.',
          components: [new ActionRowBuilder().addComponents(roleSelect)],
          ephemeral: true
        });
        return;
      }

      // Edit meta (multi-role & per-product selection)
      if (interaction.customId === 'meta_edit') {
        if (!canManageMetas(interaction.member)) {
          await interaction.reply({ content: 'Você não tem permissão para gerenciar metas.', ephemeral: true });
          return;
        }
        const roleOptions = getConfiguredRoleOptions(interaction.guild);
        if (!roleOptions.length) {
          await interaction.reply({ content: 'Não há metas cadastradas para editar.', ephemeral: true });
          return;
        }
        const roleSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_edit_roles')
          .setPlaceholder('Selecione um ou mais cargos com metas')
          .addOptions(roleOptions)
          .setMinValues(1)
          .setMaxValues(Math.min(roleOptions.length, 25));
        touchSession(adminSessions, interaction.user.id, { action: 'edit' });
        await interaction.reply({
          content: 'Escolha os cargos e, em seguida, as metas que deseja atualizar.',
          components: [new ActionRowBuilder().addComponents(roleSelect)],
          ephemeral: true
        });
        return;
      }

      // Delete meta (per role/product)
      if (interaction.customId === 'meta_delete') {
        if (!canManageMetas(interaction.member)) {
          await interaction.reply({ content: 'Você não tem permissão para gerenciar metas.', ephemeral: true });
          return;
        }
        const roleOptions = getConfiguredRoleOptions(interaction.guild);
        if (!roleOptions.length) {
          await interaction.reply({ content: 'Não há metas cadastradas para excluir.', ephemeral: true });
          return;
        }
        const roleSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_delete_roles')
          .setPlaceholder('Selecione um ou mais cargos para filtrar')
          .addOptions(roleOptions)
          .setMinValues(1)
          .setMaxValues(Math.min(roleOptions.length, 25));
        touchSession(adminSessions, interaction.user.id, { action: 'delete' });
        await interaction.reply({
          content: 'Escolha os cargos e, depois, quais metas deseja remover.',
          components: [new ActionRowBuilder().addComponents(roleSelect)],
          ephemeral: true
        });
        return;
      }

      if (interaction.customId === 'meta_report') {
        if (!canManageMetas(interaction.member)) {
          await interaction.reply({ content: 'Você não tem permissão para consultar o relatório.', ephemeral: true });
          return;
        }
        await interaction.reply({ content: describeGoals(), ephemeral: true });
        return;
      }

      if (interaction.customId === 'meta_finalize') {
        if (!canManageMetas(interaction.member)) {
          await interaction.reply({ content: 'Você não tem permissão para fechar as metas.', ephemeral: true });
          return;
        }
        data.progresso = {};
        data.semana = new Date().toISOString().slice(0, 10);
        saveData();
        await interaction.reply({ content: 'Metas encerradas e dados reiniciados para a próxima semana.', ephemeral: true });
        return;
      }

      // Farm
      if (interaction.customId === 'farm_open') {
        const options = getAvailableProductsForMember(interaction.member);
        if (!options.length) {
          await interaction.reply({ content: 'Você não possui metas ativas para seus cargos.', ephemeral: true });
          return;
        }
        const select = new StringSelectMenuBuilder()
          .setCustomId('farm_select_product')
          .setPlaceholder('Selecione o produto entregue')
          .addOptions(options);
        touchSession(farmSessions, interaction.user.id, { action: 'farm' });
        await interaction.reply({ content: 'Escolha o produto da sua entrega.', components: [new ActionRowBuilder().addComponents(select)], ephemeral: true });
        return;
      }
    }

    // ---------- Selects
    if (interaction.isStringSelectMenu()) {
      // Helper to enumerate combos (role::product)
      function buildComboOptions(guild, roleIds) {
        const combos = [];
        for (const roleId of roleIds) {
          const goals = data.objetivos[roleId] || {};
          const role = guild.roles.cache.get(roleId);
          const roleName = role ? role.name : roleId;
          for (const product of Object.keys(goals)) {
            combos.push({
              label: `${roleName} — ${product}`.substring(0, 100),
              value: `${roleId}::${product}`
            });
          }
        }
        return combos.slice(0, 25);
      }

      if (interaction.customId === 'meta_create_roles') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'create') {
          await interaction.reply({ content: 'Sessão expirada. Clique novamente em 📥 Criar Meta.', ephemeral: true });
          return;
        }
        const roleIds = interaction.values.slice(0, 25);
        touchSession(adminSessions, interaction.user.id, { roleIds });
        const modal = new ModalBuilder()
          .setCustomId('meta_create_multi')
          .setTitle('Nova Meta')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId('products').setLabel('Produtos (um por linha ou separados por vírgula)').setStyle(TextInputStyle.Paragraph).setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId('targetValue').setLabel('Meta (valor numérico)').setStyle(TextInputStyle.Short).setMaxLength(20).setRequired(true)
            )
          );
        await interaction.showModal(modal);
        return;
      }

      if (interaction.customId === 'meta_edit_roles') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'edit') {
          await interaction.reply({ content: 'Sessão expirada. Clique novamente em ✏️ Editar Meta.', ephemeral: true });
          return;
        }
        const roleIds = interaction.values.slice(0, 25);
        const combos = buildComboOptions(interaction.guild, roleIds);
        if (!combos.length) {
          await interaction.update({ content: 'Seleção sem metas cadastradas. Ajuste os cargos.', components: [] });
          return;
        }
        const roleOptions = getConfiguredRoleOptions(interaction.guild).map((opt) => ({ ...opt, default: roleIds.includes(opt.value) }));
        const roleSelect = new StringSelectMenuBuilder().setCustomId('meta_edit_roles').setPlaceholder('Selecione os cargos').addOptions(roleOptions).setMinValues(1).setMaxValues(Math.min(roleOptions.length, 25));
        const comboSelect = new StringSelectMenuBuilder().setCustomId('meta_edit_targets').setPlaceholder('Escolha as metas para atualizar').addOptions(combos).setMinValues(1).setMaxValues(combos.length);
        touchSession(adminSessions, interaction.user.id, { roleIds });
        await interaction.update({ content: 'Selecione quais metas desses cargos você deseja editar.', components: [new ActionRowBuilder().addComponents(roleSelect), new ActionRowBuilder().addComponents(comboSelect)] });
        return;
      }

      if (interaction.customId === 'meta_edit_targets') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'edit' || !session.roleIds?.length) {
          await interaction.reply({ content: 'Seleção inválida. Reinicie a edição.', ephemeral: true });
          return;
        }
        const combos = interaction.values.slice(0, 25);
        touchSession(adminSessions, interaction.user.id, { combos });
        const modal = new ModalBuilder()
          .setCustomId('meta_edit_value')
          .setTitle('Atualizar Metas')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId('targetValue').setLabel('Novo valor (aplicado a todas as metas selecionadas)').setStyle(TextInputStyle.Short).setMaxLength(20).setRequired(true)
            )
          );
        await interaction.showModal(modal);
        return;
      }

      if (interaction.customId === 'meta_delete_roles') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'delete') {
          await interaction.reply({ content: 'Sessão expirada. Clique novamente em ❌ Excluir Meta.', ephemeral: true });
          return;
        }
        const roleIds = interaction.values.slice(0, 25);
        const combos = buildComboOptions(interaction.guild, roleIds);
        if (!combos.length) {
          await interaction.update({ content: 'Os cargos escolhidos não possuem metas registradas.', components: [] });
          return;
        }
        const roleOptions = getConfiguredRoleOptions(interaction.guild).map((opt) => ({ ...opt, default: roleIds.includes(opt.value) }));
        const roleSelect = new StringSelectMenuBuilder().setCustomId('meta_delete_roles').setPlaceholder('Selecione os cargos').addOptions(roleOptions).setMinValues(1).setMaxValues(Math.min(roleOptions.length, 25));
        const comboSelect = new StringSelectMenuBuilder().setCustomId('meta_delete_combos').setPlaceholder('Escolha as metas que deseja remover').addOptions(combos).setMinValues(1).setMaxValues(combos.length);
        touchSession(adminSessions, interaction.user.id, { roleIds });
        await interaction.update({ content: 'Selecione exatamente quais metas serão removidas.', components: [new ActionRowBuilder().addComponents(roleSelect), new ActionRowBuilder().addComponents(comboSelect)] });
        return;
      }

      if (interaction.customId === 'farm_select_product') {
        const session = farmSessions.get(interaction.user.id);
        if (!session || session.action !== 'farm') {
          await interaction.reply({ content: 'Sessão expirada. Clique novamente em 📥 Inserir Farm.', ephemeral: true });
          return;
        }
        const [roleId, product] = interaction.values[0].split('::');
        touchSession(farmSessions, interaction.user.id, { roleId, product });
        const modal = new ModalBuilder()
          .setCustomId('farm_submit')
          .setTitle('Registrar Farm')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId('amount').setLabel('Quantidade entregue').setStyle(TextInputStyle.Short).setMaxLength(20).setRequired(true)
            )
          );
        await interaction.showModal(modal);
        return;
      }
    }

    // ---------- Modals
    if (interaction.isModalSubmit()) {
      if (interaction.customId === 'register_modal') {
        const payload = {
          fullName: interaction.fields.getTextInputValue('fullName').trim(),
          playerId: interaction.fields.getTextInputValue('playerId').trim(),
          phone: interaction.fields.getTextInputValue('phone').trim(),
          recruiter: interaction.fields.getTextInputValue('recruiter').trim()
        };
        data.registros[interaction.user.id] = payload;
        saveData();
        const member = interaction.member;
        const nickname = `${payload.fullName} | ${payload.playerId}`;
        await member.setNickname(nickname).catch(() => null);
        if (process.env.ROLE_ID) await member.roles.add(process.env.ROLE_ID).catch(() => null);
        await logRegistration(member, payload);
        await interaction.reply({ content: 'Solicitação registrada com sucesso!', ephemeral: true });
        return;
      }

      if (interaction.customId === 'meta_create_multi') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'create' || !session.roleIds?.length) {
          await interaction.reply({ content: 'Sessão expirada. Clique novamente em Criar Meta.', ephemeral: true });
          return;
        }
        const productsInput = interaction.fields.getTextInputValue('products') || '';
        const productNames = productsInput
          .split(/[\n,]/g)
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 25);
        const targetValue = Number((interaction.fields.getTextInputValue('targetValue') || '').replace(/[^\d.-]/g, ''));
        if (!productNames.length) {
          await interaction.reply({ content: 'Informe ao menos um produto (um por linha ou separados por vírgula).', ephemeral: true });
          return;
        }
        if (Number.isNaN(targetValue) || targetValue <= 0) {
          await interaction.reply({ content: 'Valor inválido. Informe um número positivo.', ephemeral: true });
          return;
        }
        const created = [];
        for (const roleId of session.roleIds) {
          if (!data.objetivos[roleId]) data.objetivos[roleId] = {};
          for (const productName of productNames) {
            data.objetivos[roleId][productName] = targetValue;
            created.push({ roleId, product: productName });
          }
        }
        saveData();
        adminSessions.delete(interaction.user.id);
        const preview = created.slice(0, 10).map((e) => `• <@&${e.roleId}> — ${e.product}`).join('\n');
        const more = created.length > 10 ? `\n... e mais ${created.length - 10} metas.` : '';
        await interaction.reply({ content: `Metas criadas (${formatCurrency(targetValue)}):\n${preview}${more}`, ephemeral: true });
        return;
      }

      if (interaction.customId === 'meta_edit_value') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'edit' || !session.combos?.length) {
          await interaction.reply({ content: 'Sessão expirada. Clique novamente em Editar Meta.', ephemeral: true });
          return;
        }
        const targetValue = Number((interaction.fields.getTextInputValue('targetValue') || '').replace(/[^\d.-]/g, ''));
        if (Number.isNaN(targetValue) || targetValue <= 0) {
          await interaction.reply({ content: 'Valor inválido. Informe um número positivo.', ephemeral: true });
          return;
        }
        const updated = [];
        for (const combo of session.combos.slice(0, 25)) {
          const [roleId, product] = combo.split('::');
          if (!roleId || !product) continue;
          if (!data.objetivos[roleId]) data.objetivos[roleId] = {};
          data.objetivos[roleId][product] = targetValue;
          updated.push({ roleId, product });
        }
        saveData();
        adminSessions.delete(interaction.user.id);
        const preview = updated.slice(0, 10).map((e) => `• <@&${e.roleId}> — ${e.product}`).join('\n');
        const more = updated.length > 10 ? `\n... e mais ${updated.length - 10}.` : '';
        await interaction.reply({ content: updated.length ? `Metas atualizadas para ${formatCurrency(targetValue)}:\n${preview}${more}` : 'Nenhuma meta foi atualizada.', ephemeral: true });
        return;
      }

      if (interaction.customId === 'farm_submit') {
        const session = farmSessions.get(interaction.user.id);
        if (!session || session.action !== 'farm' || !session.roleId || !session.product) {
          await interaction.reply({ content: 'Sessão expirada. Clique novamente em Inserir Farm.', ephemeral: true });
          return;
        }
        const amount = Number((interaction.fields.getTextInputValue('amount') || '').replace(/[^\d.-]/g, ''));
        if (Number.isNaN(amount) || amount <= 0) {
          await interaction.reply({ content: 'Informe um número positivo.', ephemeral: true });
          return;
        }
        ensureMemberEntry(interaction.user.id);
        if (!data.progresso[interaction.user.id].roles[session.roleId]) {
          data.progresso[interaction.user.id].roles[session.roleId] = {};
        }
        const current = data.progresso[interaction.user.id].roles[session.roleId][session.product] || 0;
        const newTotal = current + amount;
        data.progresso[interaction.user.id].roles[session.roleId][session.product] = newTotal;
        saveData();

        const target = data.objetivos[session.roleId]?.[session.product] || 0;
        const remaining = target - newTotal;
        const completed = remaining <= 0;
        const feedback = completed
          ? `✅ Meta de ${session.product} batida!`
          : `⚠️ Você entregou ${formatCurrency(amount)} de ${session.product}. Faltam ${formatCurrency(Math.max(remaining, 0))} para completar a meta.`;

        await interaction.reply({ content: feedback, ephemeral: true });
        await logFarm(interaction.member, session.roleId, session.product, amount, newTotal, completed);
        return;
      }
    }
  } catch (error) {
    console.error('Interaction handler error:', error);
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: 'Ocorreu um erro ao processar sua interação.', ephemeral: true });
    }
  }
});

client.login(process.env.DISCORD_TOKEN);
