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

const DATA_PATH = path.join(__dirname, 'data.json');
const REGISTRATIONS_PATH = path.join(__dirname, 'registrations.json');
const WEEKLY_RESET_INTERVAL_MS = 60 * 60 * 1000; // 1h
const CHANNEL_CLEANUP_DELAY_MS = 15 * 1000;
const MAX_DELIVERY_HISTORY = 5000;
const STATUS_TYPES = ['concluido', 'pendente'];

let legacyRegistrations = null;

function getWeekStart(date = new Date()) {
  const reference = new Date(date);
  const day = reference.getDay(); // Sunday = 0
  const diff = reference.getDate() - day + (day === 0 ? -6 : 1); // shift to Monday
  reference.setDate(diff);
  reference.setHours(0, 0, 0, 0);
  return reference;
}

function getCurrentWeekKey(date = new Date()) {
  return getWeekStart(date).toISOString().slice(0, 10);
}

function normalizeWeekKey(value) {
  if (!value) {
    return getCurrentWeekKey();
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return getCurrentWeekKey();
  }
  return getWeekStart(parsed).toISOString().slice(0, 10);
}

function createDefaultState() {
  return {
    semana: getCurrentWeekKey(),
    objetivos: {},
    progresso: {},
    panelMessages: {},
    entregas: [],
    memberStatus: {},
    statusBoards: {
      concluido: {},
      pendente: {}
    }
  };
}

function loadData() {
  try {
    const defaults = createDefaultState();
    if (!fs.existsSync(DATA_PATH)) {
      fs.writeFileSync(DATA_PATH, JSON.stringify(defaults, null, 2));
      return { ...defaults };
    }
    const raw = fs.readFileSync(DATA_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    legacyRegistrations = parsed.registros || null;
    delete parsed.registros;
    return {
      ...defaults,
      ...parsed,
      semana: normalizeWeekKey(parsed.semana || defaults.semana),
      objetivos: parsed.objetivos || {},
      progresso: parsed.progresso || {},
      panelMessages: parsed.panelMessages || {},
      entregas: Array.isArray(parsed.entregas) ? parsed.entregas : [],
      memberStatus: parsed.memberStatus || {},
      statusBoards: parsed.statusBoards || {
        concluido: {},
        pendente: {}
      }
    };
  } catch (error) {
    console.error('[DATA] Failed to load data.json', error);
    return createDefaultState();
  }
}

let data = loadData();

function saveData() {
  fs.writeFileSync(DATA_PATH, JSON.stringify(data, null, 2));
}

function loadRegistrations(fallback = null) {
  try {
    if (!fs.existsSync(REGISTRATIONS_PATH)) {
      const initial = fallback || {};
      fs.writeFileSync(REGISTRATIONS_PATH, JSON.stringify(initial, null, 2));
      return initial;
    }
    const raw = fs.readFileSync(REGISTRATIONS_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    console.error('[DATA] Failed to load registrations', error);
    return fallback || {};
  }
}

let registrations = loadRegistrations(legacyRegistrations);

function saveRegistrations() {
  fs.writeFileSync(REGISTRATIONS_PATH, JSON.stringify(registrations, null, 2));
}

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
  if (!process.env[key]) {
    console.warn(`[ENV] Missing value for ${key}.`);
  }
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages
  ],
  partials: [Partials.Channel, Partials.Message, Partials.GuildMember]
});

const ADMIN_PERMISSIONS = new PermissionsBitField([
  PermissionsBitField.Flags.Administrator,
  PermissionsBitField.Flags.ManageGuild,
  PermissionsBitField.Flags.ManageRoles
]);

const adminSessions = new Map();
const farmSessions = new Map();
const SESSION_TTL_MS = 5 * 60 * 1000;

function touchSession(map, userId, payload) {
  const current = map.get(userId) || {};
  const entry = { ...current, ...payload, expiresAt: Date.now() + SESSION_TTL_MS };
  map.set(userId, entry);
  const timer = setTimeout(() => {
    const current = map.get(userId);
    if (current && current.expiresAt <= Date.now()) {
      map.delete(userId);
    }
  }, SESSION_TTL_MS + 1000);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
}

function getPanelKeyByChannel(channelId) {
  if (!channelId) {
    return null;
  }
  if (channelId === process.env.REG_CHANNEL) {
    return 'register';
  }
  if (channelId === process.env.META_CHANNEL) {
    return 'meta';
  }
  if (channelId === process.env.FARM_CHANNEL) {
    return 'farm';
  }
  return null;
}

function getBoardKey(roleId, product) {
  return `${roleId}::${product}`;
}

function parseBoardKey(key) {
  if (!key) {
    return { roleId: null, product: null };
  }
  const [roleId, ...rest] = key.split('::');
  return { roleId, product: rest.join('::') };
}

function formatDateRange(date) {
  return date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
}

function getWeekRangeLabel(weekKey = data.semana) {
  const start = getWeekStart(new Date(weekKey));
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  return `${formatDateRange(start)} à ${formatDateRange(end)}`;
}

function formatDateTime(isoString) {
  if (!isoString) {
    return '';
  }
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}
function buildRegistrationEmbed() {
  return new EmbedBuilder()
    .setTitle('📥 Registro de Set')
    .setDescription(
      [
        'Clique em **📥 Solicitar Set** para preencher seus dados.',
        'O registro é enviado de forma privada.',
        'Após o envio, seu cargo será atualizado automaticamente.'
      ].join('\n')
    )
    .setColor(0x5865f2);
}

function buildRegistrationComponents() {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('register_open')
        .setLabel('📥 Solicitar Set')
        .setStyle(ButtonStyle.Primary)
    )
  ];
}

function buildMetaPanelEmbed() {
  return new EmbedBuilder()
    .setTitle('🎯 Painel de Metas Semanais')
    .setDescription(
      [
        'Gerencie metas por cargo usando as ações abaixo.',
        'Crie, edite, exclua e acompanhe o status.',
        'Use **🏁 Fechar Meta** para emitir o relatório final e resetar a semana.'
      ].join('\n')
    )
    .setColor(0xf1c40f);
}

function buildMetaPanelComponents() {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('meta_create')
        .setLabel('📥 Criar Meta')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId('meta_edit')
        .setLabel('✏️ Editar Meta')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId('meta_delete')
        .setLabel('❌ Excluir Meta')
        .setStyle(ButtonStyle.Danger)
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('meta_report')
        .setLabel('📊 Relatório Atual')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId('meta_finalize')
        .setLabel('🏁 Fechar Meta')
        .setStyle(ButtonStyle.Secondary)
    )
  ];
}

function buildFarmPanelEmbed() {
  return new EmbedBuilder()
    .setTitle('🚜 Registro de Farm')
    .setDescription(
      [
        'Clique em **📥 Inserir Farm** para registrar sua entrega.',
        'Selecione o produto do seu cargo e informe a quantidade.',
        'Você receberá um feedback automático sobre o progresso.'
      ].join('\n')
    )
    .setColor(0x2ecc71);
}

function buildFarmPanelComponents() {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('farm_open')
        .setLabel('📥 Inserir Farm')
        .setStyle(ButtonStyle.Primary)
    )
  ];
}

async function ensurePanelMessage(channelId, panelKey, embedBuilder, componentBuilders) {
  if (!channelId) {
    return;
  }
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel || !channel.isTextBased()) {
      return;
    }
    const payload = {
      embeds: [embedBuilder()],
      components: componentBuilders()
    };
    const storedId = data.panelMessages[panelKey];
    if (storedId) {
      try {
        const message = await channel.messages.fetch(storedId);
        if (message.author.id === client.user.id) {
          await message.edit(payload);
          return;
        }
      } catch (error) {
        console.warn(`[PANEL] Recreating panel ${panelKey}: ${error.message}`);
      }
    }
    const sent = await channel.send(payload);
    data.panelMessages[panelKey] = sent.id;
    saveData();
  } catch (error) {
    console.error(`[PANEL] Failed to ensure panel ${panelKey}`, error);
  }
}

function ensureMemberEntry(userId) {
  if (!data.progresso[userId]) {
    data.progresso[userId] = { roles: {} };
  }
  if (!data.progresso[userId].roles) {
    data.progresso[userId].roles = {};
  }
}

function formatCurrency(value) {
  return Number(value).toLocaleString('pt-BR');
}

function recordDeliveryEntry(entry) {
  if (!Array.isArray(data.entregas)) {
    data.entregas = [];
  }
  const payload = {
    ...entry,
    timestamp: entry.timestamp || new Date().toISOString()
  };
  data.entregas.push(payload);
  if (data.entregas.length > MAX_DELIVERY_HISTORY) {
    data.entregas.splice(0, data.entregas.length - MAX_DELIVERY_HISTORY);
  }
}

function ensureStatusStores() {
  if (!data.memberStatus) {
    data.memberStatus = {};
  }
  if (!data.statusBoards) {
    data.statusBoards = { concluido: {}, pendente: {} };
  }
}
function canManageMetas(member) {
  if (!member) {
    return false;
  }
  if (member.permissions.has(PermissionsBitField.Flags.Administrator)) {
    return true;
  }
  return member.permissions.any(ADMIN_PERMISSIONS);
}

function getRoleOptions(guild) {
  return guild.roles.cache
    .filter((role) => role.id !== guild.id && !role.managed)
    .sort((a, b) => b.position - a.position)
    .map((role) => ({
      label: role.name.substring(0, 100),
      value: role.id
    }))
    .slice(0, 25);
}

function getConfiguredRoleOptions(guild) {
  return Object.keys(data.objetivos)
    .map((roleId) => {
      const role = guild.roles.cache.get(roleId);
      if (!role) {
        return null;
      }
      return {
        label: role.name.substring(0, 100),
        value: roleId
      };
    })
    .filter(Boolean)
    .slice(0, 25);
}

function getProductOptions(roleId) {
  const objectives = data.objetivos[roleId] || {};
  const options = Object.entries(objectives).map(([product, amount]) => ({
    label: `${product} (meta ${formatCurrency(amount)})`.substring(0, 100),
    value: product
  }));
  if (options.length < 25) {
    options.push({
      label: '➕ Novo produto',
      value: '__new__'
    });
  }
  return options;
}

function describeGoals() {
  const entries = Object.entries(data.objetivos);
  if (!entries.length) {
    return 'Nenhuma meta cadastrada no momento.';
  }
  const lines = [];
  for (const [roleId, goals] of entries) {
    const goalLines = Object.entries(goals).map(
      ([product, amount]) => `• ${product}: ${formatCurrency(amount)}`
    );
    lines.push(`<@&${roleId}>:\n${goalLines.join('\n')}`);
  }
  return lines.join('\n\n');
}

function sumProgress(userId, roleId, product) {
  const userEntry = data.progresso[userId];
  if (!userEntry) {
    return 0;
  }
  const roleEntry = userEntry.roles?.[roleId];
  if (!roleEntry) {
    return 0;
  }
  return roleEntry[product] || 0;
}

async function updateStatusBoards(member, evaluation) {
  ensureStatusStores();
  const userId = member.id;
  const displayName = member.displayName || member.user?.username || member.user?.tag;
  const userBoards = data.memberStatus[userId] || {};
  const relevantBoards = new Set();
  for (const [roleId, goals] of Object.entries(data.objetivos)) {
    if (!member.roles.cache.has(roleId)) {
      continue;
    }
    for (const product of Object.keys(goals)) {
      relevantBoards.add(getBoardKey(roleId, product));
    }
  }
  const pendingMap = new Map();
  for (const entry of evaluation.missing || []) {
    pendingMap.set(getBoardKey(entry.roleId, entry.product), entry);
  }
  const touchedBoards = new Set();
  for (const boardKey of relevantBoards) {
    const miss = pendingMap.get(boardKey);
    if (miss) {
      userBoards[boardKey] = {
        status: 'pendente',
        displayName,
        remaining: miss.remaining,
        updatedAt: new Date().toISOString()
      };
    } else {
      const { roleId, product } = parseBoardKey(boardKey);
      const total = sumProgress(userId, roleId, product);
      userBoards[boardKey] = {
        status: 'concluido',
        displayName,
        total,
        completedAt: new Date().toISOString()
      };
    }
    touchedBoards.add(boardKey);
  }
  for (const boardKey of Object.keys(userBoards)) {
    if (!relevantBoards.has(boardKey)) {
      delete userBoards[boardKey];
      touchedBoards.add(boardKey);
    }
  }
  if (Object.keys(userBoards).length) {
    data.memberStatus[userId] = userBoards;
  } else {
    delete data.memberStatus[userId];
  }
  saveData();
  for (const boardKey of touchedBoards) {
    await refreshStatusBoard(boardKey);
  }
}

async function refreshStatusBoard(boardKey) {
  ensureStatusStores();
  const { roleId, product } = parseBoardKey(boardKey);
  if (!roleId || !product) {
    return;
  }
  const target = data.objetivos[roleId]?.[product] || 0;
  const weekLabel = getWeekRangeLabel();
  const concludedEntries = [];
  const pendingEntries = [];
  for (const [userId, boards] of Object.entries(data.memberStatus || {})) {
    const entry = boards[boardKey];
    if (!entry) {
      continue;
    }
    if (entry.status === 'concluido') {
      concludedEntries.push({ userId, ...entry });
    } else if (entry.status === 'pendente') {
      pendingEntries.push({ userId, ...entry });
    }
  }
  await updateStatusBoardMessage('concluido', boardKey, concludedEntries, {
    roleId,
    product,
    target,
    weekLabel
  });
  await updateStatusBoardMessage('pendente', boardKey, pendingEntries, {
    roleId,
    product,
    target,
    weekLabel
  });
}

async function updateStatusBoardMessage(type, boardKey, entries, meta) {
  const channelId =
    type === 'concluido' ? process.env.CONCLUIDA_CHANNEL : process.env.PENDENTE_CHANNEL;
  if (!channelId) {
    return;
  }
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased()) {
    return;
  }
  ensureStatusStores();
  if (!data.statusBoards[type]) {
    data.statusBoards[type] = {};
  }
  const store = data.statusBoards[type];
  let entry = store[boardKey];
  if (!entry || entry.week !== data.semana) {
    entry = { week: data.semana, messageId: null };
    store[boardKey] = entry;
  }
  const payload = buildStatusBoardPayload(type, entries, meta);
  if (!payload) {
    return;
  }
  if (entry.messageId) {
    const message = await channel.messages.fetch(entry.messageId).catch(() => null);
    if (message) {
      await message.edit(payload).catch(() => null);
      return;
    }
    entry.messageId = null;
  }
  const sent = await channel.send(payload).catch(() => null);
  if (sent) {
    entry.messageId = sent.id;
    entry.week = data.semana;
    saveData();
  }
}

function buildStatusBoardPayload(type, entries, meta) {
  const { roleId, product, target, weekLabel } = meta;
  const icon = type === 'concluido' ? '✅' : '⌛';
  const roleLabel = roleId ? `<@&${roleId}>` : 'Cargo';
  const titleParts = [
    `${icon} ${product}`,
    target ? `Meta ${formatCurrency(target)}` : 'Meta não definida',
    weekLabel
  ];
  const lines = entries.length
    ? entries
        .sort((a, b) => (a.displayName || '').localeCompare(b.displayName || ''))
        .map((entry, index) => {
          const name = entry.displayName || `<@${entry.userId}>`;
          if (type === 'concluido') {
            const when = formatDateTime(entry.completedAt) || 'sem horário';
            return `${index + 1}. ${name} — Total ${formatCurrency(entry.total || 0)} • ${when}`;
          }
          return `${index + 1}. ${name} — Faltam ${formatCurrency(entry.remaining || 0)}`;
        })
    : ['Nenhum registro ainda nesta semana.'];
  const description = lines.slice(0, 40).join('\n');
  const embed = new EmbedBuilder()
    .setTitle(titleParts.filter(Boolean).join(' | ').slice(0, 256))
    .setDescription(description.slice(0, 4000))
    .setColor(type === 'concluido' ? 0x2ecc71 : 0xe67e22)
    .setFooter({ text: `${roleLabel} • Semana ${weekLabel}` })
    .setTimestamp();
  return { embeds: [embed] };
}

function clearBoardState(boardKey) {
  ensureStatusStores();
  for (const type of STATUS_TYPES) {
    if (data.statusBoards[type]) {
      delete data.statusBoards[type][boardKey];
    }
  }
  for (const [userId, boards] of Object.entries(data.memberStatus || {})) {
    if (boards && boards[boardKey]) {
      delete boards[boardKey];
      if (!Object.keys(boards).length) {
        delete data.memberStatus[userId];
      }
    }
  }
}

function cleanupProgressForProduct(roleId, product) {
  for (const [userId, entry] of Object.entries(data.progresso || {})) {
    if (!entry?.roles?.[roleId]) {
      continue;
    }
    delete entry.roles[roleId][product];
    if (!Object.keys(entry.roles[roleId]).length) {
      delete entry.roles[roleId];
    }
    if (!Object.keys(entry.roles).length) {
      delete data.progresso[userId];
    }
  }
}

function recalculateBoardSnapshots(boardKey) {
  ensureStatusStores();
  const { roleId, product } = parseBoardKey(boardKey);
  if (!roleId || !product) {
    return;
  }
  const target = data.objetivos[roleId]?.[product] || 0;
  for (const [userId, boards] of Object.entries(data.memberStatus || {})) {
    if (!boards[boardKey]) {
      continue;
    }
    const displayName = boards[boardKey].displayName;
    const total = sumProgress(userId, roleId, product);
    if (target > 0 && total >= target) {
      boards[boardKey] = {
        status: 'concluido',
        displayName,
        total,
        completedAt: new Date().toISOString()
      };
    } else {
      boards[boardKey] = {
        status: 'pendente',
        displayName,
        remaining: Math.max(target - total, 0),
        updatedAt: new Date().toISOString()
      };
    }
  }
  saveData();
}
function evaluateMemberProgress(member) {
  const result = { isComplete: true, missing: [] };
  const userId = member.id;
  for (const [roleId, goals] of Object.entries(data.objetivos)) {
    if (!member.roles.cache.has(roleId)) {
      continue;
    }
    const roleName = member.guild.roles.cache.get(roleId)?.name || 'Cargo';
    for (const [product, target] of Object.entries(goals)) {
      const delivered = sumProgress(userId, roleId, product);
      const remaining = target - delivered;
      if (remaining > 0) {
        result.isComplete = false;
        result.missing.push({
          roleId,
          roleName,
          product,
          remaining
        });
      }
    }
  }
  return result;
}

async function logFarm(member, roleId, product, amount, total, completed) {
  const logChannelId = process.env.LOG_CHANNEL;
  if (!logChannelId) {
    return;
  }
  const channel = await client.channels.fetch(logChannelId).catch(() => null);
  if (!channel?.isTextBased()) {
    return;
  }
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
  if (!logChannelId) {
    return;
  }
  const channel = await client.channels.fetch(logChannelId).catch(() => null);
  if (!channel?.isTextBased()) {
    return;
  }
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

function getAvailableProductsForMember(member) {
  const options = [];
  for (const [roleId, goals] of Object.entries(data.objetivos)) {
    if (!member.roles.cache.has(roleId)) {
      continue;
    }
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

async function sendWeeklyReport(guild) {
  const logChannelId = process.env.LOG_CHANNEL;
  if (!logChannelId) {
    return;
  }
  const channel = await client.channels.fetch(logChannelId).catch(() => null);
  if (!channel?.isTextBased()) {
    return;
  }
  if (!Object.keys(data.objetivos).length) {
    await channel.send('📊 **Relatório da Semana**\nNenhuma meta cadastrada.').catch(() => null);
    return;
  }
  const lines = ['📊 **Relatório da Semana**', ''];
  for (const [roleId, goals] of Object.entries(data.objetivos)) {
    const role = guild.roles.cache.get(roleId);
    const roleName = role ? role.name : `Cargo ${roleId}`;
    const members = role ? Array.from(role.members.values()) : [];
    const completed = [];
    const pending = [];
    for (const member of members) {
      const evaluation = evaluateMemberProgress(member);
      if (evaluation.isComplete) {
        completed.push(member.displayName);
      } else {
        const missingForRole = evaluation.missing
          .filter((entry) => entry.roleId === roleId)
          .map((entry) => `${entry.product} faltando ${formatCurrency(entry.remaining)}`)
          .join(', ');
        pending.push(`${member.displayName} (faltando ${missingForRole})`);
      }
    }
    lines.push(`Cargo: ${roleName}`);
    lines.push(`✅ Concluíram: ${completed.length ? completed.join(', ') : 'Nenhum'}`);
    lines.push(`❌ Pendentes: ${pending.length ? pending.join(', ') : 'Nenhum'}`);
    lines.push('');
  }
  await channel.send(lines.join('\n')).catch(() => null);
}

async function resetWeekData() {
  data.progresso = {};
  data.entregas = [];
  data.memberStatus = {};
  data.statusBoards = { concluido: {}, pendente: {} };
  data.semana = getCurrentWeekKey();
  saveData();
  await ensurePanelMessage(
    process.env.META_CHANNEL,
    'meta',
    buildMetaPanelEmbed,
    () => buildMetaPanelComponents()
  );
  await ensurePanelMessage(
    process.env.FARM_CHANNEL,
    'farm',
    buildFarmPanelEmbed,
    () => buildFarmPanelComponents()
  );
  await ensurePanelMessage(
    process.env.REG_CHANNEL,
    'register',
    buildRegistrationEmbed,
    () => buildRegistrationComponents()
  );
  for (const [roleId, goals] of Object.entries(data.objetivos)) {
    for (const product of Object.keys(goals)) {
      await refreshStatusBoard(getBoardKey(roleId, product));
    }
  }
}

async function ensureWeeklyReset() {
  const storedWeek = normalizeWeekKey(data.semana);
  const currentWeek = getCurrentWeekKey();
  if (storedWeek !== currentWeek) {
    console.log('[RESET] Automatic weekly reset triggered.');
    await resetWeekData();
  }
}
client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}`);
  await ensureWeeklyReset();
  await ensurePanelMessage(
    process.env.REG_CHANNEL,
    'register',
    buildRegistrationEmbed,
    () => buildRegistrationComponents()
  );
  await ensurePanelMessage(
    process.env.META_CHANNEL,
    'meta',
    buildMetaPanelEmbed,
    () => buildMetaPanelComponents()
  );
  await ensurePanelMessage(
    process.env.FARM_CHANNEL,
    'farm',
    buildFarmPanelEmbed,
    () => buildFarmPanelComponents()
  );
  const resetTimer = setInterval(() => {
    ensureWeeklyReset().catch((error) =>
      console.error('[RESET] Failed to evaluate automatic weekly reset', error)
    );
  }, WEEKLY_RESET_INTERVAL_MS);
  if (typeof resetTimer.unref === 'function') {
    resetTimer.unref();
  }
});

client.on('messageCreate', (message) => {
  if (!message.guild || message.author.bot) {
    return;
  }
  const panelKey = getPanelKeyByChannel(message.channelId);
  if (!panelKey) {
    return;
  }
  const panelMessageId = data.panelMessages?.[panelKey];
  if (panelMessageId && message.id === panelMessageId) {
    return;
  }
  if (!message.deletable) {
    return;
  }
  const timer = setTimeout(() => {
    message.delete().catch(() => null);
  }, CHANNEL_CLEANUP_DELAY_MS);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
});
client.on('interactionCreate', async (interaction) => {
  try {
    if (interaction.isButton()) {
      if (interaction.customId === 'register_open') {
        const modal = new ModalBuilder()
          .setCustomId('register_modal')
          .setTitle('Registro de Set')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('fullName')
                .setLabel('Nome e Sobrenome')
                .setStyle(TextInputStyle.Short)
                .setMaxLength(100)
                .setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('playerId')
                .setLabel('ID')
                .setStyle(TextInputStyle.Short)
                .setMaxLength(50)
                .setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('phone')
                .setLabel('Telefone')
                .setStyle(TextInputStyle.Short)
                .setMaxLength(50)
                .setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('recruiter')
                .setLabel('Recrutador')
                .setStyle(TextInputStyle.Short)
                .setMaxLength(100)
                .setRequired(true)
            )
          );
        await interaction.showModal(modal);
        return;
      }
      if (interaction.customId === 'meta_create') {
        if (!canManageMetas(interaction.member)) {
          await interaction.reply({
            content: 'Você não tem permissão para gerenciar metas.',
            ephemeral: true
          });
          return;
        }
        const roleOptions = getRoleOptions(interaction.guild);
        if (!roleOptions.length) {
          await interaction.reply({
            content: 'Nenhum cargo disponível para criar metas.',
            ephemeral: true
          });
          return;
        }
        const roleSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_create_role')
          .setPlaceholder('Selecione o cargo alvo')
          .addOptions(roleOptions);
        const productSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_create_product')
          .setPlaceholder('Selecione um cargo antes')
          .addOptions({ label: 'Aguardando cargo', value: '__placeholder__' })
          .setDisabled(true);
        touchSession(adminSessions, interaction.user.id, { action: 'create' });
        await interaction.reply({
          content: 'Defina o cargo e o produto da nova meta.',
          components: [
            new ActionRowBuilder().addComponents(roleSelect),
            new ActionRowBuilder().addComponents(productSelect)
          ],
          ephemeral: true
        });
        return;
      }
      if (interaction.customId === 'meta_edit') {
        if (!canManageMetas(interaction.member)) {
          await interaction.reply({
            content: 'Você não tem permissão para gerenciar metas.',
            ephemeral: true
          });
          return;
        }
        const roleOptions = getConfiguredRoleOptions(interaction.guild);
        if (!roleOptions.length) {
          await interaction.reply({
            content: 'Não há metas cadastradas para editar.',
            ephemeral: true
          });
          return;
        }
        const roleSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_edit_role')
          .setPlaceholder('Selecione o cargo da meta')
          .addOptions(roleOptions);
        touchSession(adminSessions, interaction.user.id, { action: 'edit' });
        await interaction.reply({
          content: 'Selecione o cargo e o produto que deseja editar.',
          components: [new ActionRowBuilder().addComponents(roleSelect)],
          ephemeral: true
        });
        return;
      }
      if (interaction.customId === 'meta_delete') {
        if (!canManageMetas(interaction.member)) {
          await interaction.reply({
            content: 'Você não tem permissão para gerenciar metas.',
            ephemeral: true
          });
          return;
        }
        const roleOptions = getConfiguredRoleOptions(interaction.guild);
        if (!roleOptions.length) {
          await interaction.reply({
            content: 'Não há metas cadastradas para excluir.',
            ephemeral: true
          });
          return;
        }
        const roleSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_delete_role')
          .setPlaceholder('Selecione o cargo da meta')
          .addOptions(roleOptions);
        touchSession(adminSessions, interaction.user.id, { action: 'delete' });
        await interaction.reply({
          content: 'Selecione o cargo e o produto que deseja excluir.',
          components: [new ActionRowBuilder().addComponents(roleSelect)],
          ephemeral: true
        });
        return;
      }
      if (interaction.customId === 'meta_report') {
        if (!canManageMetas(interaction.member)) {
          await interaction.reply({
            content: 'Você não tem permissão para consultar o relatório.',
            ephemeral: true
          });
          return;
        }
        await interaction.reply({
          content: describeGoals(),
          ephemeral: true
        });
        return;
      }
      if (interaction.customId === 'meta_finalize') {
        if (!canManageMetas(interaction.member)) {
          await interaction.reply({
            content: 'Você não tem permissão para fechar as metas.',
            ephemeral: true
          });
          return;
        }
        if (!Object.keys(data.objetivos).length) {
          await interaction.reply({
            content: 'Não há metas cadastradas para serem finalizadas.',
            ephemeral: true
          });
          return;
        }
        await sendWeeklyReport(interaction.guild);
        await resetWeekData();
        await interaction.reply({
          content: 'Metas encerradas e dados reiniciados para a próxima semana.',
          ephemeral: true
        });
        return;
      }
      if (interaction.customId === 'farm_open') {
        const options = getAvailableProductsForMember(interaction.member);
        if (!options.length) {
          await interaction.reply({
            content: 'Você não possui metas ativas para seus cargos.',
            ephemeral: true
          });
          return;
        }
        const select = new StringSelectMenuBuilder()
          .setCustomId('farm_select_product')
          .setPlaceholder('Selecione o produto entregue')
          .addOptions(options);
        touchSession(farmSessions, interaction.user.id, { action: 'farm' });
        await interaction.reply({
          content: 'Escolha o produto da sua entrega.',
          components: [new ActionRowBuilder().addComponents(select)],
          ephemeral: true
        });
        return;
      }
    } else if (interaction.isStringSelectMenu()) {
      if (interaction.customId === 'meta_create_role') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'create') {
          await interaction.reply({
            content: 'Sessão expirada. Clique novamente em 📥 Criar Meta.',
            ephemeral: true
          });
          return;
        }
        const roleId = interaction.values[0];
        const roleOptions = getRoleOptions(interaction.guild).map((option) => ({
          ...option,
          default: option.value === roleId
        }));
        const productOptions = getProductOptions(roleId);
        touchSession(adminSessions, interaction.user.id, {
          action: session.action,
          roleId
        });
        const roleSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_create_role')
          .setPlaceholder('Selecione o cargo alvo')
          .addOptions(roleOptions);
        const productSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_create_product')
          .setPlaceholder('Selecione o produto')
          .addOptions(productOptions);
        await interaction.update({
          content: `Cargo selecionado: <@&${roleId}>. Escolha o produto.`,
          components: [
            new ActionRowBuilder().addComponents(roleSelect),
            new ActionRowBuilder().addComponents(productSelect)
          ]
        });
        return;
      }
      if (interaction.customId === 'meta_create_product') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'create' || !session.roleId) {
          await interaction.reply({
            content: 'Selecione primeiro o cargo da meta.',
            ephemeral: true
          });
          return;
        }
        const value = interaction.values[0];
        if (value === '__placeholder__') {
          await interaction.reply({
            content: 'Selecione um cargo antes de escolher o produto.',
            ephemeral: true
          });
          return;
        }
        if (value === '__new__') {
          touchSession(adminSessions, interaction.user.id, {
            action: session.action,
            roleId: session.roleId,
            newProduct: true
          });
          const modal = new ModalBuilder()
            .setCustomId('meta_create_new')
            .setTitle('Nova Meta')
            .addComponents(
              new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                  .setCustomId('productName')
                  .setLabel('Produto')
                  .setStyle(TextInputStyle.Short)
                  .setMaxLength(50)
                  .setRequired(true)
              ),
              new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                  .setCustomId('targetValue')
                  .setLabel('Meta (valor numérico)')
                  .setStyle(TextInputStyle.Short)
                  .setMaxLength(20)
                  .setRequired(true)
              )
            );
          await interaction.showModal(modal);
          return;
        }
        touchSession(adminSessions, interaction.user.id, {
          action: session.action,
          roleId: session.roleId,
          product: value
        });
        const modal = new ModalBuilder()
          .setCustomId('meta_create_value')
          .setTitle('Definir Meta')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('targetValue')
                .setLabel('Meta (valor numérico)')
                .setStyle(TextInputStyle.Short)
                .setMaxLength(20)
                .setRequired(true)
            )
          );
        await interaction.showModal(modal);
        return;
      }
      if (interaction.customId === 'meta_edit_role') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'edit') {
          await interaction.reply({
            content: 'Sessão expirada. Clique novamente em ✏️ Editar Meta.',
            ephemeral: true
          });
          return;
        }
        const roleId = interaction.values[0];
        const roleOptions = getConfiguredRoleOptions(interaction.guild).map((option) => ({
          ...option,
          default: option.value === roleId
        }));
        const productOptions = getProductOptions(roleId).filter(
          (option) => option.value !== '__new__'
        );
        touchSession(adminSessions, interaction.user.id, {
          action: session.action,
          roleId
        });
        if (!productOptions.length) {
          await interaction.update({
            content: 'Esse cargo não possui metas cadastradas.',
            components: []
          });
          return;
        }
        const roleSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_edit_role')
          .setPlaceholder('Selecione o cargo da meta')
          .addOptions(roleOptions);
        const productSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_edit_product')
          .setPlaceholder('Selecione o produto para editar')
          .addOptions(productOptions);
        await interaction.update({
          content: `Cargo selecionado: <@&${roleId}>.`,
          components: [
            new ActionRowBuilder().addComponents(roleSelect),
            new ActionRowBuilder().addComponents(productSelect)
          ]
        });
        return;
      }
      if (interaction.customId === 'meta_edit_product') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'edit' || !session.roleId) {
          await interaction.reply({
            content: 'Seleção inválida. Reinicie a edição.',
            ephemeral: true
          });
          return;
        }
        const product = interaction.values[0];
        touchSession(adminSessions, interaction.user.id, {
          action: session.action,
          roleId: session.roleId,
          product
        });
        const modal = new ModalBuilder()
          .setCustomId('meta_edit_value')
          .setTitle('Editar Meta')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('targetValue')
                .setLabel('Nova meta (valor numérico)')
                .setStyle(TextInputStyle.Short)
                .setMaxLength(20)
                .setRequired(true)
            )
          );
        await interaction.showModal(modal);
        return;
      }
      if (interaction.customId === 'meta_delete_role') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'delete') {
          await interaction.reply({
            content: 'Sessão expirada. Clique novamente em ❌ Excluir Meta.',
            ephemeral: true
          });
          return;
        }
        const roleId = interaction.values[0];
        const roleOptions = getConfiguredRoleOptions(interaction.guild).map((option) => ({
          ...option,
          default: option.value === roleId
        }));
        const productOptions = getProductOptions(roleId).filter(
          (option) => option.value !== '__new__'
        );
        touchSession(adminSessions, interaction.user.id, {
          action: session.action,
          roleId
        });
        if (!productOptions.length) {
          await interaction.update({
            content: 'Esse cargo não possui metas cadastradas.',
            components: []
          });
          return;
        }
        const roleSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_delete_role')
          .setPlaceholder('Selecione o cargo da meta')
          .addOptions(roleOptions);
        const productSelect = new StringSelectMenuBuilder()
          .setCustomId('meta_delete_product')
          .setPlaceholder('Selecione o produto para excluir')
          .addOptions(productOptions);
        await interaction.update({
          content: `Cargo selecionado: <@&${roleId}>.`,
          components: [
            new ActionRowBuilder().addComponents(roleSelect),
            new ActionRowBuilder().addComponents(productSelect)
          ]
        });
        return;
      }
      if (interaction.customId === 'meta_delete_product') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'delete' || !session.roleId) {
          await interaction.reply({
            content: 'Seleção inválida. Reinicie a exclusão.',
            ephemeral: true
          });
          return;
        }
        const roleId = session.roleId;
        const product = interaction.values[0];
        const boardKey = getBoardKey(roleId, product);
        if (data.objetivos[roleId]) {
          delete data.objetivos[roleId][product];
          if (!Object.keys(data.objetivos[roleId]).length) {
            delete data.objetivos[roleId];
          }
        }
        cleanupProgressForProduct(roleId, product);
        clearBoardState(boardKey);
        saveData();
        adminSessions.delete(interaction.user.id);
        await interaction.update({
          content: `Meta de **${product}** removida com sucesso.`,
          components: []
        });
        return;
      }
      if (interaction.customId === 'farm_select_product') {
        const session = farmSessions.get(interaction.user.id);
        if (!session || session.action !== 'farm') {
          await interaction.reply({
            content: 'Sessão expirada. Clique novamente em 📥 Inserir Farm.',
            ephemeral: true
          });
          return;
        }
        const [roleId, product] = interaction.values[0].split('::');
        touchSession(farmSessions, interaction.user.id, {
          action: session.action,
          roleId,
          product
        });
        const modal = new ModalBuilder()
          .setCustomId('farm_submit')
          .setTitle('Registrar Farm')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('amount')
                .setLabel('Quantidade entregue')
                .setStyle(TextInputStyle.Short)
                .setMaxLength(20)
                .setRequired(true)
            )
          );
        await interaction.showModal(modal);
        return;
      }
    } else if (interaction.isModalSubmit()) {
      if (interaction.customId === 'register_modal') {
        const payload = {
          fullName: interaction.fields.getTextInputValue('fullName').trim(),
          playerId: interaction.fields.getTextInputValue('playerId').trim(),
          phone: interaction.fields.getTextInputValue('phone').trim(),
          recruiter: interaction.fields.getTextInputValue('recruiter').trim(),
          submittedAt: new Date().toISOString()
        };
        registrations[interaction.user.id] = payload;
        saveRegistrations();
        const member = interaction.member;
        const nickname = `${payload.fullName} | ${payload.playerId}`;
        await member.setNickname(nickname).catch(() => null);
        if (process.env.ROLE_ID) {
          await member.roles.add(process.env.ROLE_ID).catch(() => null);
        }
        await logRegistration(member, payload);
        await interaction.reply({
          content: 'Solicitação registrada com sucesso!',
          ephemeral: true
        });
        return;
      }
      if (interaction.customId === 'meta_create_value' || interaction.customId === 'meta_create_new') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'create' || !session.roleId) {
          await interaction.reply({
            content: 'Sessão expirada. Clique novamente em 📥 Criar Meta.',
            ephemeral: true
          });
          return;
        }
        const isNew = interaction.customId === 'meta_create_new';
        const productName = isNew
          ? interaction.fields.getTextInputValue('productName').trim()
          : session.product;
        const targetValue = Number(
          interaction.fields.getTextInputValue('targetValue').replace(/[^\d.-]/g, '')
        );
        if (!productName || Number.isNaN(targetValue) || targetValue <= 0) {
          await interaction.reply({
            content: 'Valor inválido. Informe um número positivo.',
            ephemeral: true
          });
          return;
        }
        if (!data.objetivos[session.roleId]) {
          data.objetivos[session.roleId] = {};
        }
        data.objetivos[session.roleId][productName] = targetValue;
        saveData();
        await refreshStatusBoard(getBoardKey(session.roleId, productName));
        adminSessions.delete(interaction.user.id);
        await interaction.reply({
          content: `Meta de **${productName}** para <@&${session.roleId}> definida em ${formatCurrency(
            targetValue
          )}.`,
          ephemeral: true
        });
        return;
      }
      if (interaction.customId === 'meta_edit_value') {
        const session = adminSessions.get(interaction.user.id);
        if (!session || session.action !== 'edit' || !session.roleId || !session.product) {
          await interaction.reply({
            content: 'Sessão expirada. Clique novamente em ✏️ Editar Meta.',
            ephemeral: true
          });
          return;
        }
        const targetValue = Number(
          interaction.fields.getTextInputValue('targetValue').replace(/[^\d.-]/g, '')
        );
        if (Number.isNaN(targetValue) || targetValue <= 0) {
          await interaction.reply({
            content: 'Valor inválido. Informe um número positivo.',
            ephemeral: true
          });
          return;
        }
        if (!data.objetivos[session.roleId]) {
          data.objetivos[session.roleId] = {};
        }
        const boardKey = getBoardKey(session.roleId, session.product);
        data.objetivos[session.roleId][session.product] = targetValue;
        saveData();
        recalculateBoardSnapshots(boardKey);
        await refreshStatusBoard(boardKey);
        adminSessions.delete(interaction.user.id);
        await interaction.reply({
          content: `Meta de **${session.product}** atualizada para ${formatCurrency(targetValue)}.`,
          ephemeral: true
        });
        return;
      }
      if (interaction.customId === 'farm_submit') {
        const session = farmSessions.get(interaction.user.id);
        if (!session || session.action !== 'farm' || !session.roleId || !session.product) {
          await interaction.reply({
            content: 'Sessão expirada. Clique novamente em 📥 Inserir Farm.',
            ephemeral: true
          });
          return;
        }
        const amount = Number(
          interaction.fields.getTextInputValue('amount').replace(/[^\d.-]/g, '')
        );
        if (Number.isNaN(amount) || amount <= 0) {
          await interaction.reply({
            content: 'Informe um número positivo.',
            ephemeral: true
          });
          return;
        }
        ensureMemberEntry(interaction.user.id);
        if (!data.progresso[interaction.user.id].roles[session.roleId]) {
          data.progresso[interaction.user.id].roles[session.roleId] = {};
        }
        const current =
          data.progresso[interaction.user.id].roles[session.roleId][session.product] || 0;
        const newTotal = current + amount;
        data.progresso[interaction.user.id].roles[session.roleId][session.product] = newTotal;
        const target = data.objetivos[session.roleId]?.[session.product] || 0;
        const remaining = target - newTotal;
        const completed = remaining <= 0;
        const justCompleted = completed && target > 0 && current < target;
        const timestamp = new Date().toISOString();
        recordDeliveryEntry({
          userId: interaction.user.id,
          displayName: interaction.member?.displayName || interaction.user.username,
          guildId: interaction.guildId,
          roleId: session.roleId,
          product: session.product,
          amount,
          total: newTotal,
          completed,
          completedAt: justCompleted ? timestamp : null,
          timestamp
        });
        saveData();
        farmSessions.delete(interaction.user.id);
        const feedback = completed
          ? `✅ Meta de ${session.product} batida!`
          : `⚠️ Você entregou ${formatCurrency(amount)} de ${session.product}. Faltam ${formatCurrency(
              Math.max(remaining, 0)
            )} para completar a meta.`;
        await interaction.reply({
          content: feedback,
          ephemeral: true
        });
        await logFarm(interaction.member, session.roleId, session.product, amount, newTotal, completed);
        const evaluation = evaluateMemberProgress(interaction.member);
        await updateStatusBoards(interaction.member, evaluation);
        return;
      }
    }
  } catch (error) {
    console.error('Interaction handler error:', error);
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      await interaction.reply({
        content: 'Ocorreu um erro ao processar sua interação.',
        ephemeral: true
      });
    }
  }
});

client.login(process.env.DISCORD_TOKEN);
