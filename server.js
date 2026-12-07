// AntiSplit Update + Users Server — v4
// Só para o AntiSplit Engine. Sem comunidade, sem posts.
// Funções:
//   1. Update: GET /api/update/latest, GET /api/update/history, POST /api/admin/updates
//   2. Usuários: o app manda perfil + heartbeat, o servidor salva em data/users.json
//      e o ADM vê quem está online, bloqueia ou remove o usuário.
//   3. Mensagens do ADM: POST /api/admin/messages (para todos ou para 1 usuário),
//      GET /api/messages?deviceFingerprint=... (o app busca na tela Update KS).
//   4. ADM web: abra /admin no navegador (precisa do ADMIN_TOKEN).
//
// PERSISTÊNCIA (v4 — corrige o sumiço de dados no Render gratuito):
// O disco do Render gratuito é efêmero: a cada redeploy/restart os arquivos
// data/*.json são apagados, e é por isso que mensagens e atualizações somem.
// Com DATABASE_URL configurado (PostgreSQL gratuito do Render), o servidor
// espelha tudo no banco: ao ligar, carrega os dados do banco; a cada
// mudança, grava no banco. Sem DATABASE_URL, continua só com os arquivos,
// como antes — funciona, mas não sobrevive a restart/redeploy.
//
// Variáveis de ambiente no Render:
//   ADMIN_TOKEN = senha longa só sua
//   PORT        = o Render define sozinho

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// PostgreSQL opcional — só é usado se DATABASE_URL estiver configurado.
// O require fica em try/catch para o servidor continuar subindo mesmo
// sem a lib instalada (modo só-arquivos).
let Pool = null;
try { Pool = require('pg').Pool; } catch (e) { Pool = null; }
const pool = (Pool && process.env.DATABASE_URL)
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  : null;

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const ONLINE_MS = 120000; // online = heartbeat nos últimos 2 minutos

app.use(cors());
app.use(express.json({ limit: '2mb' }));

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const UPDATES_FILE = path.join(DATA_DIR, 'updates.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');

function loadJson(file) {
  try {
    if (!fs.existsSync(file)) return [];
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) {
    console.error('Erro ao ler ' + file, e);
    return [];
  }
}

function saveJson(file, list) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, file);
  // Espelha no Postgres quando configurado (não trava a resposta se falhar)
  dbPersist().catch(function (e) { console.error('dbPersist falhou', e.message); });
}

// ===== PERSISTÊNCIA NO POSTGRES (v4) =====
// Cada coleção vira uma tabela com (id TEXT PRIMARY KEY, data JSONB).
// O objeto inteiro é guardado como JSON — sem mapear campo por campo.
function dbTableFor(file) {
  if (file === USERS_FILE) return 'antisplit_users';
  if (file === UPDATES_FILE) return 'antisplit_updates';
  return 'antisplit_messages';
}
function dbIdFor(file, item) {
  if (file === USERS_FILE) return item.deviceFingerprint;
  return item.id;
}

async function dbInit() {
  if (!pool) { console.log('Sem DATABASE_URL: usando só arquivos data/*.json'); return; }
  try {
    await pool.query('CREATE TABLE IF NOT EXISTS antisplit_users (id TEXT PRIMARY KEY, data JSONB NOT NULL)');
    await pool.query('CREATE TABLE IF NOT EXISTS antisplit_updates (id TEXT PRIMARY KEY, data JSONB NOT NULL)');
    await pool.query('CREATE TABLE IF NOT EXISTS antisplit_messages (id TEXT PRIMARY KEY, data JSONB NOT NULL)');
    // Carrega do banco; se o banco estiver vazio e os arquivos tiverem
    // dados (primeira migração), sobe os arquivos para o banco.
    for (const file of [USERS_FILE, UPDATES_FILE, MESSAGES_FILE]) {
      const table = dbTableFor(file);
      const res = await pool.query('SELECT data FROM ' + table);
      if (res.rows.length > 0) {
        const list = res.rows.map(r => r.data);
        fs.writeFileSync(file, JSON.stringify(list, null, 2));
        console.log('[DB] Carregados ' + list.length + ' registros de ' + table);
      } else if (loadJson(file).length > 0) {
        console.log('[DB] Banco vazio, subindo arquivos locais para ' + table);
      }
    }
    await dbPersist();
    console.log('[DB] Persistência Postgres ativa');
  } catch (e) {
    console.error('[DB] Falha ao iniciar Postgres, seguindo só com arquivos:', e.message);
  }
}

async function dbPersist() {
  if (!pool) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const file of [USERS_FILE, UPDATES_FILE, MESSAGES_FILE]) {
      const table = dbTableFor(file);
      const list = loadJson(file);
      await client.query('DELETE FROM ' + table);
      for (const item of list) {
        const id = dbIdFor(file, item);
        if (!id) continue;
        await client.query('INSERT INTO ' + table + ' (id, data) VALUES ($1, $2)', [String(id), item]);
      }
    }
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (ignored) {}
    throw e;
  } finally {
    client.release();
  }
}

function loadUpdates() { return loadJson(UPDATES_FILE); }
function saveUpdates(list) { saveJson(UPDATES_FILE, list); }
function loadUsers() { return loadJson(USERS_FILE); }
function saveUsers(list) { saveJson(USERS_FILE, list); }
function loadMessages() { return loadJson(MESSAGES_FILE); }
function saveMessages(list) { saveJson(MESSAGES_FILE, list); }

// Mensagem pública: target "all" = todos, ou um deviceFingerprint = só 1 usuário.
// readBy guarda os fingerprints que já leram, para o app mostrar "não lida".
function publicMessage(m, fp) {
  return {
    id: m.id,
    title: m.title,
    body: m.body,
    type: m.type || 'info',
    target: m.target,
    targetName: m.targetName || '',
    createdAt: m.createdAt || 0,
    read: fp ? (m.readBy || []).indexOf(fp) >= 0 : false,
  };
}

function isOnline(u) {
  return u.lastSeen && (Date.now() - u.lastSeen) < ONLINE_MS;
}

function publicUser(u) {
  return {
    deviceFingerprint: u.deviceFingerprint,
    name: u.name || '',
    username: u.username || '',
    bio: u.bio || '',
    avatar: u.avatar || '',
    appId: u.appId || 'antisplit-engine',
    appVersion: u.appVersion || '',
    blocked: !!u.blocked,
    online: isOnline(u),
    createdAt: u.createdAt || 0,
    lastSeen: u.lastSeen || 0,
    lastSync: u.lastSync || 0,
  };
}

function publicUpdate(u) {
  return {
    appId: 'antisplit-engine',
    versionCode: u.versionCode,
    versionName: u.versionName,
    title: u.title,
    description: u.description,
    changelog: u.changelog,
    downloadUrl: u.downloadUrl,
    fileSize: u.fileSize || 0,
    sha256: u.sha256 || '',
    mandatory: !!u.mandatory,
    publishedAt: u.publishedAt,
  };
}

function latestPublished() {
  return loadUpdates()
    .filter(u => u.published)
    .sort((a, b) => b.versionCode - a.versionCode)[0] || null;
}

function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN) {
    return res.status(500).json({ error: 'ADMIN_TOKEN não configurado no servidor' });
  }
  const auth = req.headers.authorization || '';
  const token = auth.replace('Bearer ', '').trim();
  if (!token || token !== ADMIN_TOKEN) {
    return res.status(401).json({ error: 'Token inválido' });
  }
  next();
}

// ===== SAÚDE =====
app.get('/', (req, res) => {
  const users = loadUsers();
  res.json({
    status: 'ONLINE',
    app: 'antisplit-engine',
    server: 'antisplit-update-users-server v4',
    database: pool ? 'postgres' : 'arquivos',
    users: users.length,
    online: users.filter(isOnline).length,
    blocked: users.filter(u => u.blocked).length,
    updates: loadUpdates().length,
    latest: (latestPublished() || {}).versionName || null,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ONLINE', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// ===== UPDATE (igual v1) =====
app.get('/api/update/latest', (req, res) => {
  const latest = latestPublished();
  if (!latest) {
    return res.status(404).json({ error: 'Nenhuma atualização publicada', appId: 'antisplit-engine' });
  }
  res.json(publicUpdate(latest));
});

app.get('/api/update/history', (req, res) => {
  const list = loadUpdates()
    .sort((a, b) => b.versionCode - a.versionCode)
    .map(publicUpdate);
  res.json({ success: true, appId: 'antisplit-engine', updates: list });
});

app.post('/api/admin/updates', requireAdmin, (req, res) => {
  try {
    const { versionCode, versionName, title, description, changelog, downloadUrl, fileSize, sha256, mandatory } = req.body || {};
    if (!versionCode || !versionName || !downloadUrl) {
      return res.status(400).json({ error: 'versionCode, versionName e downloadUrl são obrigatórios' });
    }
    if (typeof downloadUrl !== 'string' || !downloadUrl.startsWith('https://')) {
      return res.status(400).json({ error: 'downloadUrl deve usar HTTPS' });
    }
    const vc = parseInt(versionCode, 10);
    if (isNaN(vc)) return res.status(400).json({ error: 'versionCode inválido' });

    const updates = loadUpdates();
    const maxVc = updates.reduce((m, u) => Math.max(m, u.versionCode || 0), 0);
    if (vc <= maxVc) {
      return res.status(400).json({ error: 'versionCode deve ser maior que ' + maxVc + ' (atual)' });
    }

    const update = {
      id: crypto.randomUUID(),
      appId: 'antisplit-engine',
      versionCode: vc,
      versionName: versionName,
      title: title || ('Atualização ' + versionName),
      description: description || '',
      changelog: Array.isArray(changelog) ? changelog : (changelog ? [changelog] : []),
      downloadUrl: downloadUrl,
      fileSize: fileSize || 0,
      sha256: sha256 || '',
      mandatory: !!mandatory,
      published: true,
      publishedAt: Date.now(),
      createdAt: Date.now(),
    };
    updates.push(update);
    saveUpdates(updates);
    console.log('[UPDATE] Publicada v' + versionName + ' (Code ' + vc + ')');
    res.json({ success: true, update: publicUpdate(update) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ===== USUÁRIOS — o app manda aqui =====

// Cadastro / atualização do perfil — compatível com ProfileManager V2
// POST /api/auth/profile { name, username, nick, bio, avatar, deviceFingerprint, appId, appVersion }
app.post('/api/auth/profile', (req, res) => {
  try {
    const b = req.body || {};
    const fp = (b.deviceFingerprint || '').trim();
    if (!fp) return res.status(400).json({ error: 'deviceFingerprint é obrigatório' });
    if (!b.name || !b.username) {
      return res.status(400).json({ error: 'name e username são obrigatórios' });
    }

    const users = loadUsers();
    let user = users.find(u => u.deviceFingerprint === fp);
    const now = Date.now();

    if (!user) {
      user = {
        deviceFingerprint: fp,
        token: crypto.randomBytes(16).toString('hex'),
        blocked: false,
        createdAt: now,
      };
      users.push(user);
    }
    user.name = b.name;
    user.username = b.username;
    user.bio = b.bio || '';
    // Avatar pode vir vazio — só sobrescreve quando vier algo
    if (b.avatar) user.avatar = b.avatar;
    user.appId = b.appId || 'antisplit-engine';
    user.appVersion = b.appVersion || '';
    user.lastSync = now;
    user.lastSeen = now;
    saveUsers(users);

    res.json({ success: true, token: user.token, blocked: !!user.blocked, user: publicUser(user) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Heartbeat — o app chama a cada 60s no onResume (ProfileManager.sendHeartbeatAsync)
// POST /api/presence/heartbeat { deviceFingerprint, appId, name, username, avatar, appVersion }
// Se o usuário estiver bloqueado, devolve 403 com blocked:true — o app pode travar o uso.
app.post('/api/presence/heartbeat', (req, res) => {
  try {
    const b = req.body || {};
    const fp = (b.deviceFingerprint || '').trim();
    if (!fp) return res.status(400).json({ error: 'deviceFingerprint é obrigatório' });

    const users = loadUsers();
    let user = users.find(u => u.deviceFingerprint === fp);
    const now = Date.now();

    if (!user) {
      // Usuário sem perfil cadastrado: cria um registro mínimo só com o que veio
      user = {
        deviceFingerprint: fp,
        token: crypto.randomBytes(16).toString('hex'),
        blocked: false,
        createdAt: now,
        name: b.name || '',
        username: b.username || '',
        bio: '',
        avatar: b.avatar || '',
        appId: b.appId || 'antisplit-engine',
        appVersion: b.appVersion || '',
      };
      users.push(user);
    } else {
      if (b.name) user.name = b.name;
      if (b.username) user.username = b.username;
      if (b.avatar) user.avatar = b.avatar;
      if (b.appVersion) user.appVersion = b.appVersion;
      if (b.appId) user.appId = b.appId;
    }
    user.lastSeen = now;
    saveUsers(users);

    if (user.blocked) {
      return res.status(403).json({ success: false, blocked: true, message: 'Usuário bloqueado pelo ADM' });
    }
    res.json({ success: true, blocked: false, online: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// O app pode checar se está bloqueado ao abrir
// GET /api/auth/status?deviceFingerprint=antisplit-xxx
app.get('/api/auth/status', (req, res) => {
  const fp = (req.query.deviceFingerprint || '').trim();
  if (!fp) return res.status(400).json({ error: 'deviceFingerprint é obrigatório' });
  const user = loadUsers().find(u => u.deviceFingerprint === fp);
  if (!user) return res.json({ exists: false, blocked: false });
  res.json({ exists: true, blocked: !!user.blocked, user: publicUser(user) });
});

// ===== ADM — só com ADMIN_TOKEN =====
app.get('/api/admin/users', requireAdmin, (req, res) => {
  const users = loadUsers()
    .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
    .map(publicUser);
  res.json({
    success: true,
    total: users.length,
    online: users.filter(u => u.online).length,
    blocked: users.filter(u => u.blocked).length,
    users: users,
  });
});

app.post('/api/admin/users/:fp/block', requireAdmin, (req, res) => {
  const fp = decodeURIComponent(req.params.fp);
  const users = loadUsers();
  const user = users.find(u => u.deviceFingerprint === fp);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado' });
  user.blocked = true;
  saveUsers(users);
  console.log('[ADMIN] Bloqueado ' + (user.username || fp));
  res.json({ success: true, user: publicUser(user) });
});

app.post('/api/admin/users/:fp/unblock', requireAdmin, (req, res) => {
  const fp = decodeURIComponent(req.params.fp);
  const users = loadUsers();
  const user = users.find(u => u.deviceFingerprint === fp);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado' });
  user.blocked = false;
  saveUsers(users);
  console.log('[ADMIN] Desbloqueado ' + (user.username || fp));
  res.json({ success: true, user: publicUser(user) });
});

app.delete('/api/admin/users/:fp', requireAdmin, (req, res) => {
  const fp = decodeURIComponent(req.params.fp);
  const users = loadUsers();
  const idx = users.findIndex(u => u.deviceFingerprint === fp);
  if (idx < 0) return res.status(404).json({ error: 'Usuário não encontrado' });
  const removed = users.splice(idx, 1)[0];
  saveUsers(users);
  console.log('[ADMIN] Removido ' + (removed.username || fp));
  res.json({ success: true, removed: publicUser(removed) });
});

// ===== MENSAGENS DO ADM =====
// O app busca na tela Update KS: GET /api/messages?deviceFingerprint=antisplit-xxx
// Devolve as mensagens para todos + as direcionadas a esse usuário, mais recentes primeiro.
app.get('/api/messages', (req, res) => {
  const fp = (req.query.deviceFingerprint || '').trim();
  if (!fp) return res.status(400).json({ error: 'deviceFingerprint é obrigatório' });
  const list = loadMessages()
    .filter(m => m.target === 'all' || m.target === fp)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 20)
    .map(m => publicMessage(m, fp));
  res.json({ success: true, messages: list, unread: list.filter(m => !m.read).length });
});

// Marcar como lida
app.post('/api/messages/:id/read', (req, res) => {
  const fp = ((req.body || {}).deviceFingerprint || '').trim();
  if (!fp) return res.status(400).json({ error: 'deviceFingerprint é obrigatório' });
  const messages = loadMessages();
  const m = messages.find(x => x.id === req.params.id);
  if (!m) return res.status(404).json({ error: 'Mensagem não encontrada' });
  m.readBy = m.readBy || [];
  if (m.readBy.indexOf(fp) < 0) m.readBy.push(fp);
  saveMessages(messages);
  res.json({ success: true });
});

// Criar mensagem — só com ADMIN_TOKEN
// POST /api/admin/messages { title, body, target: "all" ou deviceFingerprint, type: "info"|"warning"|"important" }
app.post('/api/admin/messages', requireAdmin, (req, res) => {
  try {
    const b = req.body || {};
    if (!b.title || !b.body) {
      return res.status(400).json({ error: 'title e body são obrigatórios' });
    }
    const target = (b.target || 'all').trim() || 'all';
    let targetName = '';
    if (target !== 'all') {
      const user = loadUsers().find(u => u.deviceFingerprint === target);
      if (!user) return res.status(404).json({ error: 'Usuário não encontrado para esse deviceFingerprint' });
      targetName = (user.name || '') + ' (@' + (user.username || '') + ')';
    }
    const messages = loadMessages();
    const m = {
      id: crypto.randomUUID(),
      title: String(b.title).slice(0, 120),
      body: String(b.body).slice(0, 2000),
      type: ['info', 'warning', 'important'].indexOf(b.type) >= 0 ? b.type : 'info',
      target: target,
      targetName: targetName,
      readBy: [],
      createdAt: Date.now(),
    };
    messages.push(m);
    // Guarda no máximo as 50 mais recentes
    const kept = messages.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 50);
    saveMessages(kept);
    console.log('[MSG] Para ' + (target === 'all' ? 'TODOS' : targetName) + ': ' + m.title);
    res.json({ success: true, message: publicMessage(m, null) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/admin/messages', requireAdmin, (req, res) => {
  const list = loadMessages()
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .map(m => publicMessage(m, null));
  res.json({ success: true, total: list.length, messages: list });
});

app.delete('/api/admin/messages/:id', requireAdmin, (req, res) => {
  const messages = loadMessages();
  const idx = messages.findIndex(x => x.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: 'Mensagem não encontrada' });
  const removed = messages.splice(idx, 1)[0];
  saveMessages(messages);
  res.json({ success: true, removed: publicMessage(removed, null) });
});

// ===== PAINEL ADM WEB =====
// O HTML do painel fica dentro do server.js para o deploy ser só 2 arquivos:
// server.js + package.json. Abra /admin no navegador com o ADMIN_TOKEN.
const ADMIN_HTML = '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ADM — AntiSplit Users</title><style>'
  + '*{box-sizing:border-box;margin:0;padding:0}body{background:#000;color:#fff;font-family:-apple-system,system-ui,sans-serif;padding:20px}'
  + 'h1{font-size:28px;margin-bottom:4px}.sub{color:#8E8E93;font-size:14px;margin-bottom:20px}'
  + '.stats{display:flex;gap:12px;margin-bottom:20px;flex-wrap:wrap}.stat{background:#1C1C1E;border:1px solid #38383A;border-radius:16px;padding:16px;flex:1;min-width:110px}.stat b{font-size:26px;display:block}.stat span{color:#8E8E93;font-size:13px}'
  + '.token-row{display:flex;gap:8px;margin-bottom:20px}input{flex:1;background:#1C1C1E;border:1px solid #38383A;color:#fff;border-radius:12px;padding:12px;font-size:15px}'
  + 'button{background:#0A84FF;color:#fff;border:0;border-radius:12px;padding:12px 18px;font-size:15px;font-weight:600;cursor:pointer}button.danger{background:#FF453A}button.grey{background:#2C2C2E;color:#0A84FF}button:disabled{opacity:.5}'
  + '.card{background:#1C1C1E;border:1px solid #38383A;border-radius:16px;padding:14px;margin-bottom:12px;display:flex;gap:12px;align-items:center}.card.blocked{opacity:.6;border-color:#FF453A}'
  + '.avatar{width:52px;height:52px;border-radius:50%;background:#2C2C2E;object-fit:cover;flex-shrink:0;display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:700;color:#0A84FF}'
  + '.info{flex:1;min-width:0}.info b{font-size:16px}.info .u{color:#0A84FF;font-size:14px}.info .meta{color:#8E8E93;font-size:12px;margin-top:4px;word-break:break-all}'
  + '.dot{width:10px;height:10px;border-radius:50%;display:inline-block;margin-right:5px}.dot.on{background:#30D158}.dot.off{background:#636366}'
  + '.actions{display:flex;flex-direction:column;gap:6px}.actions button{padding:8px 12px;font-size:13px}'
  + '#msg{color:#FF9F0A;margin-bottom:12px;min-height:18px;font-size:14px}.empty{color:#8E8E93;text-align:center;padding:40px 0}'
  + '</style></head><body><h1>AntiSplit — Usuários</h1><p class="sub">Quem está usando o app, quem está online agora e quem está bloqueado.</p>'
  + '<div class="stats"><div class="stat"><b id="stTotal">0</b><span>Total</span></div><div class="stat"><b id="stOnline" style="color:#30D158">0</b><span>Online agora</span></div><div class="stat"><b id="stBlocked" style="color:#FF453A">0</b><span>Bloqueados</span></div></div>'
  + '<div class="token-row"><input id="token" type="password" placeholder="ADMIN_TOKEN do Render"><button onclick="saveToken()">Entrar</button><button class="grey" onclick="loadUsers()">Atualizar</button></div><div id="msg"></div>'
  + '<div style="background:#1C1C1E;border:1px solid #38383A;border-radius:16px;padding:14px;margin-bottom:20px"><b>Enviar mensagem do ADM</b><div style="height:10px"></div><select id="msgTarget" style="width:100%;background:#2C2C2E;color:#fff;border:1px solid #38383A;border-radius:12px;padding:12px;font-size:15px;margin-bottom:8px"><option value="all">Todos os usuários</option></select><input id="msgTitle" placeholder="Título (ex: Atualização importante)" style="margin-bottom:8px"><textarea id="msgBody" placeholder="Mensagem..." style="width:100%;background:#1C1C1E;border:1px solid #38383A;color:#fff;border-radius:12px;padding:12px;font-size:15px;min-height:70px;margin-bottom:8px"></textarea><select id="msgType" style="width:100%;background:#2C2C2E;color:#fff;border:1px solid #38383A;border-radius:12px;padding:12px;font-size:15px;margin-bottom:8px"><option value="info">Aviso normal</option><option value="warning">Atenção</option><option value="important">Importante</option></select><button onclick="sendMessage()">Enviar mensagem</button><div id="msgSent" style="margin-top:12px"></div></div>'
  + '<div id="list"></div>'
  + '<script>'
  + 'var token=localStorage.getItem("antisplit_admin_token")||"";document.getElementById("token").value=token;'
  + 'function saveToken(){token=document.getElementById("token").value.trim();localStorage.setItem("antisplit_admin_token",token);loadUsers();}'
  + 'function msg(t){document.getElementById("msg").textContent=t||"";}'
  + 'function esc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}'
  + 'function timeAgo(ts){if(!ts)return "nunca";var s=Math.floor((Date.now()-ts)/1000);if(s<60)return "agora mesmo";if(s<3600)return Math.floor(s/60)+" min atrás";if(s<86400)return Math.floor(s/3600)+" h atrás";return Math.floor(s/86400)+" d atrás";}'
  + 'async function api(path,method){var r=await fetch(path,{method:method||"GET",headers:{"Authorization":"Bearer "+token}});var j=await r.json().catch(function(){return{}});if(!r.ok)throw new Error(j.error||("HTTP "+r.status));return j;}'
  + 'async function loadUsers(){if(!token){msg("Digite o ADMIN_TOKEN para ver os usuários.");return;}msg("Carregando...");try{var d=await api("/api/admin/users");msg("");document.getElementById("stTotal").textContent=d.total;document.getElementById("stOnline").textContent=d.online;document.getElementById("stBlocked").textContent=d.blocked;var sel=document.getElementById("msgTarget");var cur=sel.value;sel.innerHTML="<option value=\"all\">Todos os usuários</option>"+d.users.map(function(u){return "<option value=\""+esc(u.deviceFingerprint)+"\">"+esc(u.name||u.username||u.deviceFingerprint)+" (@"+esc(u.username||"")+")</option>";}).join("");if(cur)sel.value=cur;loadMessages();var list=document.getElementById("list");if(!d.users.length){list.innerHTML="<div class=\\"empty\\">Nenhum usuário ainda.<br>Quando alguém abrir o app com perfil, aparece aqui.</div>";return;}list.innerHTML=d.users.map(function(u){var av=u.avatar?"<img class=\\"avatar\\" src=\\""+esc(u.avatar)+"\\">":"<div class=\\"avatar\\">"+esc((u.name||"?").charAt(0).toUpperCase())+"</div>";return "<div class=\\"card"+(u.blocked?" blocked":"")+"\\">"+av+"<div class=\\"info\\"><b>"+esc(u.name||"(sem nome)")+"</b> <span class=\\"u\\">@"+esc(u.username||"")+"</span><br><span class=\\"dot "+(u.online?"on":"off")+"\\"></span>"+(u.online?"Online agora":"Offline")+(u.blocked?" • <b style=\\"color:#FF453A\\">BLOQUEADO</b>":"")+"<div class=\\"meta\\">Versão: "+esc(u.appVersion||"-")+" • Visto: "+timeAgo(u.lastSeen)+"<br>"+esc(u.deviceFingerprint||"")+"</div></div><div class=\\"actions\\">"+(u.blocked?"<button class=\\"grey\\" onclick=\\"unblockUser(\\u0027"+esc(u.deviceFingerprint)+"\\u0027)\\">Desbloquear</button>":"<button class=\\"danger\\" onclick=\\"blockUser(\\u0027"+esc(u.deviceFingerprint)+"\\u0027)\\">Bloquear</button>")+"<button class=\\"grey\\" onclick=\\"removeUser(\\u0027"+esc(u.deviceFingerprint)+"\\u0027)\\">Remover</button></div></div>";}).join("");}catch(e){msg("Erro: "+e.message);}}'
  + 'async function blockUser(fp){if(!confirm("Bloquear este usuário? Ele não vai mais conseguir usar o app."))return;try{await api("/api/admin/users/"+encodeURIComponent(fp)+"/block","POST");loadUsers();}catch(e){msg("Erro: "+e.message);}}'
  + 'async function unblockUser(fp){try{await api("/api/admin/users/"+encodeURIComponent(fp)+"/unblock","POST");loadUsers();}catch(e){msg("Erro: "+e.message);}}'
  + 'async function removeUser(fp){if(!confirm("Remover este usuário do banco de dados? Ele some da lista. Se abrir o app de novo, volta a aparecer."))return;try{await api("/api/admin/users/"+encodeURIComponent(fp),"DELETE");loadUsers();}catch(e){msg("Erro: "+e.message);}}'
  + 'async function sendMessage(){var t=document.getElementById("msgTitle").value.trim();var b=document.getElementById("msgBody").value.trim();if(!t||!b){msg("Escreva o título e a mensagem.");return;}try{var r=await fetch("/api/admin/messages",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+token},body:JSON.stringify({title:t,body:b,target:document.getElementById("msgTarget").value,type:document.getElementById("msgType").value})});var j=await r.json();if(!r.ok)throw new Error(j.error||("HTTP "+r.status));document.getElementById("msgTitle").value="";document.getElementById("msgBody").value="";msg("Mensagem enviada!");loadMessages();}catch(e){msg("Erro: "+e.message);}}'
  + 'async function loadMessages(){try{var d=await api("/api/admin/messages");var el=document.getElementById("msgSent");if(!d.messages.length){el.innerHTML="<div class=\"empty\" style=\"padding:10px 0\">Nenhuma mensagem enviada ainda.</div>";return;}el.innerHTML="<b>Mensagens enviadas</b>"+d.messages.map(function(m){return "<div style=\"background:#2C2C2E;border-radius:12px;padding:10px;margin-top:8px\"><b>"+esc(m.title)+"</b><br><span style=\"color:#8E8E93;font-size:13px\">"+esc(m.body)+"</span><br><span style=\"color:#8E8E93;font-size:12px\">Para: "+(m.target==="all"?"Todos":esc(m.targetName||m.target))+" • "+timeAgo(m.createdAt)+"</span> <button class=\"grey\" style=\"padding:6px 10px;font-size:12px;float:right\" onclick=\"deleteMessage(\\u0027"+m.id+"\\u0027)\">Apagar</button></div>";}).join("");}catch(e){}}'
  + 'async function deleteMessage(id){if(!confirm("Apagar esta mensagem? Ela some da tela de Update de todo mundo."))return;try{await api("/api/admin/messages/"+id,"DELETE");loadMessages();}catch(e){msg("Erro: "+e.message);}}'
  + 'if(token)loadUsers();setInterval(function(){if(token)loadUsers();},15000);'
  + '</' + 'script></body></html>';

app.get('/admin', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(ADMIN_HTML);
});

// Carrega os dados do Postgres antes de começar a responder, para
// nenhuma mensagem/atualização se perder num restart.
dbInit().catch(function (e) { console.error('[DB] dbInit falhou:', e.message); }).finally(function () {
  app.listen(PORT, () => {
    console.log('AntiSplit Update + Users Server v4 rodando na porta ' + PORT);
    if (!ADMIN_TOKEN) console.log('AVISO: configure ADMIN_TOKEN nas variáveis de ambiente!');
    if (!pool) console.log('AVISO: sem DATABASE_URL, os dados somem num redeploy/restart (disco efêmero).');
  });
});
