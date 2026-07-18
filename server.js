import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { Server as SocketServer } from 'socket.io';
import { Client, GatewayIntentBits, Partials, ChannelType } from 'discord.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 3000;
const GUILD_FILTER = (process.env.GUILD_ID || '').trim();
const SITE_USER = process.env.SITE_USER || '';
const SITE_PASS = process.env.SITE_PASS || '';
const DM_STORE = path.join(__dirname, 'dm-users.json');

// ---------- Express + Socket.IO ----------
const app = express();
const server = http.createServer(app);
const io = new SocketServer(server);

// ---------- Auth ----------
if (!SITE_USER || !SITE_PASS) {
  console.error('❌ Set SITE_USER and SITE_PASS in .env to protect the site');
  process.exit(1);
}

const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', maxAge: 24 * 60 * 60 * 1000 }, // 24h
});

app.use(sessionMiddleware);
app.use(express.urlencoded({ extended: false }));

// timing-safe credential comparison
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// simple brute-force throttle: per-IP failed attempts
const failedLogins = new Map(); // ip -> { count, until }
function isLockedOut(ip) {
  const rec = failedLogins.get(ip);
  return rec && rec.count >= 5 && Date.now() < rec.until;
}
function recordFailure(ip) {
  const rec = failedLogins.get(ip) || { count: 0, until: 0 };
  rec.count += 1;
  rec.until = Date.now() + 5 * 60 * 1000; // 5 min lockout window
  failedLogins.set(ip, rec);
}

app.get('/login', (req, res) => {
  if (req.session.authed) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/login', (req, res) => {
  const ip = req.ip;
  if (isLockedOut(ip)) {
    return res.redirect('/login?error=locked');
  }
  const { username = '', password = '' } = req.body;
  if (safeEqual(username, SITE_USER) && safeEqual(password, SITE_PASS)) {
    failedLogins.delete(ip);
    req.session.authed = true;
    return req.session.save(() => res.redirect('/'));
  }
  recordFailure(ip);
  res.redirect('/login?error=1');
});

app.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

// everything below requires login
app.use((req, res, next) => {
  if (req.session.authed) return next();
  res.redirect('/login');
});

app.use(express.static(path.join(__dirname, 'public')));

// Socket.IO shares the session — reject unauthenticated connections
io.engine.use(sessionMiddleware);
io.use((socket, next) => {
  if (socket.request.session?.authed) return next();
  next(new Error('unauthorized'));
});

// ---------- Discord bot ----------
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.DirectMessageTyping,
  ],
  partials: [Partials.Message, Partials.Channel],
});

let botReady = false;

// ---------- Serializers ----------
function serializeGuild(guild) {
  return {
    id: guild.id,
    name: guild.name,
    icon: guild.iconURL({ size: 128 }),
    memberCount: guild.memberCount,
  };
}

function serializeChannel(ch) {
  if (ch.type === ChannelType.DM) {
    const u = ch.recipient;
    return {
      id: ch.id,
      guildId: null,
      dm: true,
      name: u?.globalName || u?.username || 'Unknown user',
      avatar: u?.displayAvatarURL?.({ size: 64 }) ?? null,
      recipientId: ch.recipientId,
      type: ch.type,
      position: 0,
      parentId: null,
      topic: null,
      // derive last-activity from the snowflake of the last message
      lastMessageAt: ch.lastMessageId ? Number(BigInt(ch.lastMessageId) >> 22n) + 1420070400000 : 0,
    };
  }
  return {
    id: ch.id,
    guildId: ch.guildId,
    name: ch.name,
    type: ch.type,
    position: ch.rawPosition ?? ch.position ?? 0,
    parentId: ch.parentId,
    topic: ch.topic || null,
  };
}

function serializeMessage(msg) {
  return {
    id: msg.id,
    guildId: msg.guildId,
    channelId: msg.channelId,
    content: msg.content,
    createdAt: msg.createdTimestamp,
    editedAt: msg.editedTimestamp,
    author: {
      id: msg.author?.id,
      username: msg.author?.username ?? 'Unknown',
      displayName: msg.member?.displayName || msg.author?.globalName || msg.author?.username || 'Unknown',
      avatar: msg.author?.displayAvatarURL({ size: 64 }) ?? null,
      bot: msg.author?.bot ?? false,
    },
    attachments: [...msg.attachments.values()].map((a) => ({
      id: a.id,
      name: a.name,
      url: a.url,
      contentType: a.contentType,
    })),
    embeds: msg.embeds.map((e) => ({
      title: e.title,
      description: e.description,
      url: e.url,
      color: e.color,
      author: e.author ? { name: e.author.name, iconURL: e.author.iconURL, url: e.author.url } : null,
      fields: e.fields.map((f) => ({ name: f.name, value: f.value, inline: f.inline })),
      image: e.image?.url || null,
      thumbnail: e.thumbnail?.url || null,
      footer: e.footer ? { text: e.footer.text, iconURL: e.footer.iconURL } : null,
      timestamp: e.timestamp,
    })),
    replyToId: msg.reference?.messageId || null,
  };
}

function allowedGuild(guildId) {
  return !GUILD_FILTER || guildId === GUILD_FILTER;
}

// channel is public = visible to @everyone (never expose private channels)
function isPublicChannel(ch) {
  if (!ch?.guild) return false;
  return !!ch.permissionsFor(ch.guild.roles.everyone)?.has('ViewChannel');
}

// a channel the viewer may see: public guild channel OR a DM
function isViewableChannel(ch) {
  if (!ch) return false;
  if (ch.type === ChannelType.DM) return true;
  return allowedGuild(ch.guildId) && isPublicChannel(ch);
}

// ---------- DM persistence ----------
// remember every user the bot has DMed so conversations survive restarts
let knownDMUsers = new Set();
try {
  knownDMUsers = new Set(JSON.parse(fs.readFileSync(DM_STORE, 'utf8')));
} catch { /* first run — no store yet */ }

let dmSaveTimer = null;
function rememberDMUser(userId) {
  if (!userId || knownDMUsers.has(userId)) return;
  knownDMUsers.add(userId);
  // debounce writes
  clearTimeout(dmSaveTimer);
  dmSaveTimer = setTimeout(() => {
    fs.writeFile(DM_STORE, JSON.stringify([...knownDMUsers], null, 2), (err) => {
      if (err) console.error('dm store save:', err.message);
    });
  }, 500);
}

// re-open DM channels with all known users so they appear in the list on boot
async function restoreDMChannels() {
  let restored = 0;
  for (const userId of knownDMUsers) {
    try {
      const user = await client.users.fetch(userId);
      await user.createDM();
      restored++;
    } catch { /* user deleted / unreachable — keep going */ }
  }
  if (restored) {
    console.log(`💬 Restored ${restored} DM conversation(s)`);
    io.emit('dms:refresh', getDMChannels());
  }
}

function getDMChannels() {
  return [...client.channels.cache.values()]
    .filter((ch) => ch.type === ChannelType.DM && ch.lastMessageId)
    .map(serializeChannel)
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
}

function getGuilds() {
  return [...client.guilds.cache.values()]
    .filter((g) => allowedGuild(g.id))
    .map(serializeGuild);
}

const TEXT_TYPES = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
function getChannels(guildId) {
  const guild = client.guilds.cache.get(guildId);
  if (!guild || !allowedGuild(guildId)) return [];

  const me = guild.members.me;
  const everyone = guild.roles.everyone;
  const channels = [];
  for (const ch of guild.channels.cache.values()) {
    const isCategory = ch.type === ChannelType.GuildCategory;
    if (!isCategory && !TEXT_TYPES.has(ch.type)) continue;
    // only expose channels the bot itself can read
    if (!isCategory && me && !ch.permissionsFor(me)?.has('ViewChannel')) continue;
    // hide private channels (not visible to @everyone)
    if (!isCategory && !ch.permissionsFor(everyone)?.has('ViewChannel')) continue;
    channels.push(serializeChannel(ch));
  }
  channels.sort((a, b) => a.position - b.position);
  return channels;
}

// members grouped like Discord: hoisted roles first, then Online, then Offline
async function getMembers(guildId) {
  const guild = client.guilds.cache.get(guildId);
  if (!guild || !allowedGuild(guildId)) return { groups: [] };

  // ensure member cache is populated (needs GuildMembers intent)
  try {
    if (guild.members.cache.size < guild.memberCount) {
      await guild.members.fetch({ withPresences: true });
    }
  } catch (err) {
    console.error('member fetch:', err.message);
  }

  const serializeMember = (m) => ({
    id: m.id,
    displayName: m.displayName,
    avatar: m.displayAvatarURL({ size: 64 }),
    status: m.presence?.status || 'offline',
    bot: m.user.bot,
    roleColor: m.displayHexColor !== '#000000' ? m.displayHexColor : null,
  });

  // hoisted roles ("display separately"), highest first
  const hoistedRoles = [...guild.roles.cache.values()]
    .filter((r) => r.hoist && r.id !== guild.id)
    .sort((a, b) => b.position - a.position);

  const grouped = new Set();
  const groups = [];

  for (const role of hoistedRoles) {
    const members = [];
    for (const m of role.members.values()) {
      if (grouped.has(m.id)) continue;
      const status = m.presence?.status || 'offline';
      if (status === 'offline' || status === 'invisible') continue; // offline users fall to Offline group
      grouped.add(m.id);
      members.push(serializeMember(m));
    }
    if (members.length) {
      members.sort((a, b) => a.displayName.localeCompare(b.displayName));
      groups.push({ name: role.name, color: role.hexColor !== '#000000' ? role.hexColor : null, members });
    }
  }

  const online = [];
  const offline = [];
  for (const m of guild.members.cache.values()) {
    if (grouped.has(m.id)) continue;
    const status = m.presence?.status || 'offline';
    if (status === 'offline' || status === 'invisible') offline.push(serializeMember(m));
    else online.push(serializeMember(m));
  }
  online.sort((a, b) => a.displayName.localeCompare(b.displayName));
  offline.sort((a, b) => a.displayName.localeCompare(b.displayName));

  if (online.length) groups.push({ name: 'Online', color: null, members: online });
  // cap offline list so huge servers don't flood the UI
  if (offline.length) groups.push({ name: 'Offline', color: null, members: offline.slice(0, 100) });

  return { groups };
}

// ---------- Discord events -> broadcast ----------
client.once('clientReady', () => {
  botReady = true;
  console.log(`✅ Bot logged in as ${client.user.tag}`);
  console.log(`   Serving ${getGuilds().length} server(s)`);
  io.emit('bot:ready', { tag: client.user.tag, guilds: getGuilds(), dms: getDMChannels() });
  restoreDMChannels();
});

client.on('messageCreate', async (msg) => {
  if (msg.partial) { try { msg = await msg.fetch(); } catch { return; } }
  if (!isViewableChannel(msg.channel)) return;
  io.to(`channel:${msg.channelId}`).emit('message:new', serializeMessage(msg));
  io.emit('channel:activity', { guildId: msg.guildId, channelId: msg.channelId });
  // new/updated DM conversation -> refresh the DM list & remember the user
  if (!msg.guildId) {
    const partnerId = msg.author.id === client.user.id ? msg.channel.recipientId : msg.author.id;
    rememberDMUser(partnerId);
    io.emit('dms:refresh', getDMChannels());
  }
});

client.on('messageUpdate', async (_old, msg) => {
  try {
    if (msg.partial) msg = await msg.fetch();
    if (!isViewableChannel(msg.channel)) return;
    io.to(`channel:${msg.channelId}`).emit('message:update', serializeMessage(msg));
  } catch { /* deleted before fetch */ }
});

client.on('messageDelete', (msg) => {
  if (!isViewableChannel(msg.channel)) return;
  io.to(`channel:${msg.channelId}`).emit('message:delete', { id: msg.id, channelId: msg.channelId });
});

client.on('typingStart', (typing) => {
  if (!isViewableChannel(typing.channel)) return;
  io.to(`channel:${typing.channel.id}`).emit('typing', {
    channelId: typing.channel.id,
    user: typing.member?.displayName || typing.user.username,
  });
});

client.on('channelCreate', (ch) => {
  if (!ch.guildId || !allowedGuild(ch.guildId)) return;
  io.emit('channels:refresh', { guildId: ch.guildId, channels: getChannels(ch.guildId) });
});

client.on('channelDelete', (ch) => {
  if (!ch.guildId || !allowedGuild(ch.guildId)) return;
  io.emit('channels:refresh', { guildId: ch.guildId, channels: getChannels(ch.guildId) });
});

client.on('channelUpdate', (_old, ch) => {
  if (!ch.guildId || !allowedGuild(ch.guildId)) return;
  io.emit('channels:refresh', { guildId: ch.guildId, channels: getChannels(ch.guildId) });
});

client.on('guildCreate', () => io.emit('guilds:refresh', getGuilds()));
client.on('guildDelete', () => io.emit('guilds:refresh', getGuilds()));

// presence / member changes -> refresh member list (debounced per guild)
const memberRefreshTimers = new Map();
function scheduleMemberRefresh(guildId) {
  if (!allowedGuild(guildId) || memberRefreshTimers.has(guildId)) return;
  memberRefreshTimers.set(guildId, setTimeout(async () => {
    memberRefreshTimers.delete(guildId);
    io.to(`members:${guildId}`).emit('members:refresh', { guildId, ...(await getMembers(guildId)) });
  }, 2000));
}

client.on('presenceUpdate', (_old, presence) => {
  if (presence.guild) scheduleMemberRefresh(presence.guild.id);
});
client.on('guildMemberAdd', (m) => scheduleMemberRefresh(m.guild.id));
client.on('guildMemberRemove', (m) => scheduleMemberRefresh(m.guild.id));
client.on('guildMemberUpdate', (_old, m) => scheduleMemberRefresh(m.guild.id));

// ---------- Socket.IO handlers ----------
io.on('connection', (socket) => {
  if (botReady) {
    socket.emit('bot:ready', { tag: client.user.tag, guilds: getGuilds(), dms: getDMChannels() });
  }

  socket.on('guild:select', async (guildId, cb) => {
    // move this socket to the selected guild's member-updates room
    for (const room of socket.rooms) {
      if (room.startsWith('members:')) socket.leave(room);
    }
    socket.join(`members:${guildId}`);
    cb?.(getChannels(guildId));
    socket.emit('members:refresh', { guildId, ...(await getMembers(guildId)) });
  });

  socket.on('channel:join', async ({ channelId, prevChannelId }, cb) => {
    try {
      if (prevChannelId) socket.leave(`channel:${prevChannelId}`);

      const channel = client.channels.cache.get(channelId);
      if (!isViewableChannel(channel)) return cb?.({ error: 'Channel not found' });

      socket.join(`channel:${channelId}`);

      // fetch last 50 messages for history
      const fetched = await channel.messages.fetch({ limit: 50 });
      const history = [...fetched.values()]
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
        .map(serializeMessage);

      cb?.({ channel: serializeChannel(channel), messages: history, hasMore: fetched.size === 50 });
    } catch (err) {
      console.error('channel:join error:', err.message);
      cb?.({ error: 'Could not load messages (missing permission?)' });
    }
  });

  socket.on('channel:history', async ({ channelId, beforeId }, cb) => {
    try {
      const channel = client.channels.cache.get(channelId);
      if (!isViewableChannel(channel)) return cb?.({ error: 'Channel not found' });

      const fetched = await channel.messages.fetch({ limit: 50, before: beforeId });
      const messages = [...fetched.values()]
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
        .map(serializeMessage);

      cb?.({ messages, hasMore: fetched.size === 50 });
    } catch (err) {
      console.error('channel:history error:', err.message);
      cb?.({ error: 'Could not load older messages' });
    }
  });

  // helper: resolve a channel the viewer is allowed to touch
  function resolveChannel(channelId) {
    const channel = client.channels.cache.get(channelId);
    if (!isViewableChannel(channel)) return null;
    return channel;
  }

  // list of the bot's DM conversations
  socket.on('dms:list', (cb) => cb?.(getDMChannels()));

  // open (or create) a DM with a user by ID -> returns the DM channel
  socket.on('dm:open', async ({ userId }, cb) => {
    try {
      const user = await client.users.fetch(String(userId).trim());
      const dm = await user.createDM();
      rememberDMUser(user.id);
      cb?.({ channel: serializeChannel(dm) });
      io.emit('dms:refresh', getDMChannels());
    } catch (err) {
      console.error('dm:open error:', err.message);
      cb?.({ error: 'Could not open DM (invalid user ID?)' });
    }
  });

  // send a message as the bot (optionally as a reply)
  socket.on('message:send', async ({ channelId, content, replyToId }, cb) => {
    try {
      const channel = resolveChannel(channelId);
      if (!channel) return cb?.({ error: 'Channel not found' });
      content = String(content ?? '').slice(0, 2000).trim();
      if (!content) return cb?.({ error: 'Empty message' });

      const options = { content, allowedMentions: { parse: ['users'] } }; // no @everyone/@here pings
      if (replyToId) options.reply = { messageReference: replyToId, failIfNotExists: false };

      await channel.send(options);
      cb?.({ ok: true });
    } catch (err) {
      console.error('message:send error:', err.message);
      cb?.({ error: 'Could not send (missing Send Messages permission?)' });
    }
  });

  // delete any message (needs Manage Messages for others' messages)
  socket.on('message:remove', async ({ channelId, messageId }, cb) => {
    try {
      const channel = resolveChannel(channelId);
      if (!channel) return cb?.({ error: 'Channel not found' });
      const msg = await channel.messages.fetch(messageId);
      await msg.delete();
      cb?.({ ok: true });
    } catch (err) {
      console.error('message:remove error:', err.message);
      cb?.({ error: 'Could not delete (missing Manage Messages permission?)' });
    }
  });

  // react to a message with an emoji
  socket.on('message:react', async ({ channelId, messageId, emoji }, cb) => {
    try {
      const channel = resolveChannel(channelId);
      if (!channel) return cb?.({ error: 'Channel not found' });
      const msg = await channel.messages.fetch(messageId);
      await msg.react(String(emoji).slice(0, 64));
      cb?.({ ok: true });
    } catch (err) {
      console.error('message:react error:', err.message);
      cb?.({ error: 'Could not react (invalid emoji or missing permission?)' });
    }
  });

  // show "bot is typing…" in Discord while the viewer types
  socket.on('typing:start', async ({ channelId }) => {
    try {
      const channel = resolveChannel(channelId);
      if (channel) await channel.sendTyping();
    } catch { /* non-critical */ }
  });
});

// ---------- Start ----------
if (!process.env.DISCORD_TOKEN || process.env.DISCORD_TOKEN === 'your_bot_token_here') {
  console.error('❌ Set DISCORD_TOKEN in .env (copy .env.example to .env)');
  process.exit(1);
}

client.login(process.env.DISCORD_TOKEN).catch((err) => {
  console.error('❌ Discord login failed:', err.message);
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`🌐 Web UI running at http://localhost:${PORT}`);
});
