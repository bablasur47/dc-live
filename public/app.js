/* global io */
const socket = io();

// ---------- State ----------
let guilds = [];
let dms = [];
let currentGuildId = null; // 'DMS' when viewing direct messages
let currentChannelId = null;
let hasMoreHistory = false;
let loadingHistory = false;
let oldestMessageId = null;
const typingUsers = new Map(); // name -> timeout id

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const guildBar = $('guild-bar');
const guildBarMobile = $('guild-bar-mobile');
const guildName = $('guild-name-text');
const channelPanel = $('channel-panel');
const channelList = $('channel-list');
const messagesEl = $('messages');
const chatChannelName = $('chat-channel-name');
const chatTopic = $('chat-topic');
const liveBadge = $('live-badge');
const statusDot = $('status-dot');
const statusText = $('status-text');
const typingBar = $('typing-bar');
const memberList = $('member-list');
const composer = $('composer');
const composerInput = $('composer-input');
const composerSend = $('composer-send');
const replyBar = $('reply-bar');
const replyAuthor = $('reply-author');
const replyCancel = $('reply-cancel');
const mobileMenuBtn = $('mobile-menu-btn');
const mobileCloseChannels = $('mobile-close-channels');
const mobileOverlay = $('mobile-overlay');
const tokensBtn = $('tokens-btn');

let replyTo = null; // { id, author }

// ---------- Mobile drawer ----------
function openChannelDrawer() {
  channelPanel.classList.add('drawer-open');
  mobileOverlay.classList.add('show');
}

function closeChannelDrawer() {
  channelPanel.classList.remove('drawer-open');
  mobileOverlay.classList.remove('show');
}

mobileMenuBtn.addEventListener('click', openChannelDrawer);
mobileCloseChannels.addEventListener('click', closeChannelDrawer);
mobileOverlay.addEventListener('click', closeChannelDrawer);

// ---------- Helpers ----------
function esc(s) {
  const div = document.createElement('div');
  div.textContent = s ?? '';
  return div.innerHTML;
}

function formatContent(content) {
  let html = esc(content);
  html = html.replace(/&lt;@!?\d+&gt;/g, '<span class="mention">@user</span>');
  html = html.replace(/&lt;#\d+&gt;/g, '<span class="mention">#channel</span>');
  html = html.replace(/&lt;@&amp;\d+&gt;/g, '<span class="mention">@role</span>');
  html = html.replace(/&lt;(a?):(\w+):(\d+)&gt;/g, (_, anim, name, id) =>
    `<img class="emoji" src="https://cdn.discordapp.com/emojis/${id}.${anim ? 'gif' : 'png'}?size=48" alt=":${name}:" title=":${name}:" loading="lazy" />`
  );
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  return html;
}

function isEmojiOnly(content) {
  if (!content) return false;
  const stripped = content.replace(/<a?:\w+:\d+>/g, '').replace(/\p{Extended_Pictographic}|\p{Emoji_Presentation}|‍|️/gu, '');
  const count = (content.match(/<a?:\w+:\d+>|\p{Extended_Pictographic}/gu) || []).length;
  return stripped.trim() === '' && count > 0 && count <= 6;
}

function timeStr(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function isNearBottom() {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;
}

// ---------- Render: guilds (shared helper) ----------
function buildGuildBarContent(container) {
  container.innerHTML = '';

  const dmBtn = document.createElement('button');
  dmBtn.className = 'guild-icon dm-home' + (currentGuildId === 'DMS' ? ' active' : '');
  dmBtn.title = 'Direct Messages';
  dmBtn.textContent = '💬';
  dmBtn.onclick = () => { selectDMs(); closeChannelDrawer(); };
  container.appendChild(dmBtn);

  const sep = document.createElement('div');
  sep.className = 'guild-sep';
  container.appendChild(sep);

  for (const g of guilds) {
    const btn = document.createElement('button');
    btn.className = 'guild-icon' + (g.id === currentGuildId ? ' active' : '');
    btn.title = g.name;
    if (g.icon) {
      btn.innerHTML = `<img src="${esc(g.icon)}" alt="${esc(g.name)}" />`;
    } else {
      btn.textContent = g.name.split(/\s+/).map((w) => w[0]).join('').slice(0, 3).toUpperCase();
    }
    btn.onclick = () => { selectGuild(g.id); closeChannelDrawer(); };
    container.appendChild(btn);
  }
}

function renderGuilds() {
  buildGuildBarContent(guildBar);
  buildGuildBarContent(guildBarMobile);
}

// ---------- Render: channels ----------
function renderChannels(channels) {
  channelList.innerHTML = '';
  const categories = channels.filter((c) => c.type === 4);
  const textChannels = channels.filter((c) => c.type !== 4);

  const renderChannelBtn = (ch) => {
    const btn = document.createElement('button');
    btn.className = 'channel' + (ch.id === currentChannelId ? ' active' : '');
    btn.dataset.id = ch.id;
    btn.innerHTML = `<span class="hash">#</span> ${esc(ch.name)}`;
    btn.onclick = () => { selectChannel(ch); closeChannelDrawer(); };
    channelList.appendChild(btn);
  };

  textChannels.filter((c) => !c.parentId).forEach(renderChannelBtn);

  for (const cat of categories) {
    const kids = textChannels.filter((c) => c.parentId === cat.id);
    if (!kids.length) continue;
    const label = document.createElement('div');
    label.className = 'category';
    label.textContent = cat.name;
    channelList.appendChild(label);
    kids.forEach(renderChannelBtn);
  }
}

// ---------- Render: DM list ----------
function renderDMs() {
  channelList.innerHTML = '';

  const newBtn = document.createElement('button');
  newBtn.className = 'channel new-dm';
  newBtn.innerHTML = '<span class="hash">+</span> New DM';
  newBtn.onclick = openNewDM;
  channelList.appendChild(newBtn);

  if (!dms.length) {
    const empty = document.createElement('div');
    empty.className = 'member-empty';
    empty.textContent = 'No DMs yet';
    channelList.appendChild(empty);
    return;
  }

  const label = document.createElement('div');
  label.className = 'category';
  label.textContent = 'Direct Messages';
  channelList.appendChild(label);

  for (const dm of dms) {
    const btn = document.createElement('button');
    btn.className = 'channel dm' + (dm.id === currentChannelId ? ' active' : '');
    btn.dataset.id = dm.id;
    btn.innerHTML = `${
      dm.avatar
        ? `<img class="dm-avatar" src="${esc(dm.avatar)}" alt="" loading="lazy" />`
        : '<span class="hash">@</span>'
    } ${esc(dm.name)}`;
    btn.onclick = () => { selectChannel(dm); closeChannelDrawer(); };
    channelList.appendChild(btn);
  }
}

function selectDMs() {
  currentGuildId = 'DMS';
  guildName.textContent = 'Direct Messages';
  renderGuilds();
  memberList.innerHTML = '';
  socket.emit('dms:list', (list) => {
    dms = list || [];
    renderDMs();
  });
}

function openNewDM() {
  const userId = prompt('User ID to DM (right-click a user in Discord → Copy User ID):');
  if (!userId?.trim()) return;
  socket.emit('dm:open', { userId: userId.trim() }, (res) => {
    if (res?.error) return alert(res.error);
    if (res?.channel) {
      if (!dms.some((d) => d.id === res.channel.id)) dms.unshift(res.channel);
      renderDMs();
      selectChannel(res.channel);
    }
  });
}

// ---------- Render: messages ----------
let lastAuthorId = null;
let lastMsgTs = 0;

function renderEmbed(e) {
  const color = e.color ? `#${e.color.toString(16).padStart(6, '0')}` : 'var(--accent)';

  const author = e.author
    ? `<div class="embed-author">${e.author.iconURL ? `<img src="${esc(e.author.iconURL)}" alt="" />` : ''}${
        e.author.url
          ? `<a href="${esc(e.author.url)}" target="_blank" rel="noopener">${esc(e.author.name)}</a>`
          : esc(e.author.name)
      }</div>`
    : '';

  const title = e.title
    ? `<div class="embed-title">${
        e.url ? `<a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.title)}</a>` : esc(e.title)
      }</div>`
    : '';

  const desc = e.description ? `<div class="embed-desc">${formatContent(e.description)}</div>` : '';

  const fields = e.fields?.length
    ? `<div class="embed-fields">${e.fields.map((f) =>
        `<div class="embed-field${f.inline ? ' inline' : ''}"><div class="embed-field-name">${formatContent(f.name)}</div><div>${formatContent(f.value)}</div></div>`
      ).join('')}</div>`
    : '';

  const image = e.image ? `<img class="embed-image" src="${esc(e.image)}" alt="" loading="lazy" />` : '';
  const thumb = e.thumbnail ? `<img class="embed-thumb" src="${esc(e.thumbnail)}" alt="" loading="lazy" />` : '';

  const footerParts = [];
  if (e.footer?.text) footerParts.push(esc(e.footer.text));
  if (e.timestamp) footerParts.push(esc(new Date(e.timestamp).toLocaleString()));
  const footer = footerParts.length
    ? `<div class="embed-footer">${e.footer?.iconURL ? `<img src="${esc(e.footer.iconURL)}" alt="" />` : ''}${footerParts.join(' • ')}</div>`
    : '';

  if (!author && !title && !desc && !fields && !image && !thumb && !footer) return '';

  return `<div class="embed" style="border-left-color:${color}">
    <div class="embed-main">${author}${title}${desc}${fields}${image}${footer}</div>
    ${thumb}
  </div>`;
}

function messageNode(m) {
  const compact = m.author.id === lastAuthorId && m.createdAt - lastMsgTs < 5 * 60 * 1000;
  lastAuthorId = m.author.id;
  lastMsgTs = m.createdAt;

  const div = document.createElement('div');
  div.className = 'msg' + (compact ? ' compact' : '');
  div.dataset.id = m.id;

  const attachmentsHtml = m.attachments.map((a) => {
    if (a.contentType?.startsWith('image/')) {
      return `<div class="attachment"><img src="${esc(a.url)}" alt="${esc(a.name)}" loading="lazy" /></div>`;
    }
    return `<div class="attachment"><a href="${esc(a.url)}" target="_blank" rel="noopener">📎 ${esc(a.name)}</a></div>`;
  }).join('');

  const embedsHtml = m.embeds.map(renderEmbed).join('');

  const contentHtml = `<div class="msg-content${m.editedAt ? ' edited' : ''}${isEmojiOnly(m.content) ? ' emoji-only' : ''}">${formatContent(m.content)}</div>${attachmentsHtml}${embedsHtml}`;

  const actionsHtml = `
    <div class="msg-actions">
      <button data-act="reply" title="Reply as bot">↩</button>
      <button data-act="react" title="React">😀</button>
      <button data-act="delete" class="danger" title="Delete message">🗑</button>
    </div>`;

  if (compact) {
    div.innerHTML = `${actionsHtml}<div class="avatar-spacer"></div><div class="msg-body">${contentHtml}</div>`;
  } else {
    div.innerHTML = `${actionsHtml}
      <img class="avatar" src="${esc(m.author.avatar || '')}" alt="" onerror="this.style.visibility='hidden'" />
      <div class="msg-body">
        ${m.replyToId ? '<div class="reply-ref">reply</div>' : ''}
        <div class="msg-head">
          <span class="msg-author${m.author.bot ? ' bot-tag' : ''}">${esc(m.author.displayName)}</span>
          <span class="msg-time">${timeStr(m.createdAt)}</span>
        </div>
        ${contentHtml}
      </div>`;
  }

  div.querySelector('[data-act="reply"]').onclick = () => startReply(m);
  div.querySelector('[data-act="react"]').onclick = () => reactToMessage(m);
  div.querySelector('[data-act="delete"]').onclick = () => deleteMessage(m);
  return div;
}

function addMessage(m, { scroll = true } = {}) {
  const shouldScroll = scroll && isNearBottom();
  messagesEl.appendChild(messageNode(m));
  if (shouldScroll) scrollToBottom();
}

function systemNote(text) {
  const div = document.createElement('div');
  div.className = 'system-note';
  div.textContent = text;
  messagesEl.appendChild(div);
}

// ---------- Render: members ----------
function renderMembers(groups) {
  memberList.innerHTML = '';
  if (!groups?.length) {
    memberList.innerHTML = '<div class="member-empty">No members to show</div>';
    return;
  }
  for (const group of groups) {
    const label = document.createElement('div');
    label.className = 'member-group';
    label.textContent = `${group.name} — ${group.members.length}`;
    if (group.color) label.style.color = group.color;
    memberList.appendChild(label);

    for (const m of group.members) {
      const row = document.createElement('div');
      row.className = 'member' + (m.status === 'offline' ? ' offline' : '');
      row.title = m.displayName;
      row.innerHTML = `
        <span class="member-avatar-wrap">
          <img class="member-avatar" src="${esc(m.avatar)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'" />
          <span class="status-dot ${esc(m.status)}"></span>
        </span>
        <span class="member-name${m.bot ? ' bot-tag' : ''}"${m.roleColor ? ` style="color:${esc(m.roleColor)}"` : ''}>${esc(m.displayName)}</span>`;
      memberList.appendChild(row);
    }
  }
}

// ---------- Actions ----------
function selectGuild(guildId) {
  currentGuildId = guildId;
  const g = guilds.find((x) => x.id === guildId);
  guildName.textContent = g ? g.name : 'Unknown';
  renderGuilds();
  memberList.innerHTML = '<div class="member-empty">Loading members…</div>';
  socket.emit('guild:select', guildId, (channels) => renderChannels(channels));
}

function selectChannel(ch) {
  const prev = currentChannelId;
  currentChannelId = ch.id;
  lastAuthorId = null;
  lastMsgTs = 0;
  typingUsers.forEach((t) => clearTimeout(t));
  typingUsers.clear();
  renderTyping();

  document.querySelectorAll('.channel').forEach((el) => {
    el.classList.toggle('active', el.dataset.id === ch.id);
    if (el.dataset.id === ch.id) el.querySelector('.ping')?.remove();
  });

  chatChannelName.textContent = ch.dm ? `@ ${ch.name}` : `# ${ch.name}`;
  chatTopic.textContent = ch.topic || '';
  messagesEl.innerHTML = '<div class="system-note">Loading messages…</div>';
  cancelReply();

  socket.emit('channel:join', { channelId: ch.id, prevChannelId: prev }, (res) => {
    messagesEl.innerHTML = '';
    if (res.error) {
      systemNote(`⚠️ ${res.error}`);
      liveBadge.classList.add('hidden');
      composer.classList.add('hidden');
      return;
    }
    liveBadge.classList.remove('hidden');
    composer.classList.remove('hidden');
    composerInput.placeholder = ch.dm ? `Message @${ch.name} as the bot…` : `Message #${ch.name} as the bot…`;
    hasMoreHistory = !!res.hasMore;
    oldestMessageId = res.messages[0]?.id || null;
    res.messages.forEach((m) => addMessage(m, { scroll: false }));
    if (!res.messages.length) systemNote('No messages yet — waiting for activity…');
    scrollToBottom();
  });
}

// ---------- Infinite scroll ----------
function loadOlderMessages() {
  if (!hasMoreHistory || loadingHistory || !currentChannelId || !oldestMessageId) return;
  loadingHistory = true;
  const channelId = currentChannelId;

  const loader = document.createElement('div');
  loader.className = 'system-note';
  loader.textContent = 'Loading older messages…';
  messagesEl.prepend(loader);

  socket.emit('channel:history', { channelId, beforeId: oldestMessageId }, (res) => {
    loader.remove();
    loadingHistory = false;
    if (channelId !== currentChannelId) return;
    if (res.error || !res.messages?.length) { hasMoreHistory = false; return; }

    hasMoreHistory = !!res.hasMore;
    oldestMessageId = res.messages[0].id;

    const prevHeight = messagesEl.scrollHeight;
    const frag = document.createDocumentFragment();
    const savedAuthor = lastAuthorId, savedTs = lastMsgTs;
    lastAuthorId = null; lastMsgTs = 0;
    res.messages.forEach((m) => frag.appendChild(messageNode(m)));
    lastAuthorId = savedAuthor; lastMsgTs = savedTs;
    messagesEl.prepend(frag);
    messagesEl.scrollTop += messagesEl.scrollHeight - prevHeight;
  });
}

messagesEl.addEventListener('scroll', () => {
  if (messagesEl.scrollTop < 80) loadOlderMessages();
});

function renderTyping() {
  const names = [...typingUsers.keys()];
  if (!names.length) { typingBar.textContent = ''; return; }
  typingBar.textContent =
    names.length === 1 ? `${names[0]} is typing…`
    : names.length <= 3 ? `${names.join(', ')} are typing…`
    : 'Several people are typing…';
}

// ---------- Bot actions: send / reply / react / delete ----------
function startReply(m) {
  replyTo = { id: m.id, author: m.author.displayName };
  replyAuthor.textContent = m.author.displayName;
  replyBar.classList.remove('hidden');
  composerInput.focus();
}

function cancelReply() {
  replyTo = null;
  replyBar.classList.add('hidden');
}

function reactToMessage(m) {
  const emoji = prompt('React with emoji (e.g. 👍 or a custom emoji like <:name:id>):');
  if (!emoji?.trim()) return;
  socket.emit('message:react', { channelId: currentChannelId, messageId: m.id, emoji: emoji.trim() }, (res) => {
    if (res?.error) alert(res.error);
  });
}

function deleteMessage(m) {
  if (!confirm(`Delete this message from ${m.author.displayName}?`)) return;
  socket.emit('message:remove', { channelId: currentChannelId, messageId: m.id }, (res) => {
    if (res?.error) alert(res.error);
  });
}

function sendMessage() {
  const content = composerInput.value.trim();
  if (!content || !currentChannelId) return;
  composerSend.disabled = true;
  socket.emit('message:send', { channelId: currentChannelId, content, replyToId: replyTo?.id || null }, (res) => {
    composerSend.disabled = false;
    if (res?.error) { alert(res.error); return; }
    composerInput.value = '';
    composerInput.style.height = 'auto';
    cancelReply();
    composerInput.focus();
  });
}

composerSend.onclick = sendMessage;
replyCancel.onclick = cancelReply;

composerInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  } else if (e.key === 'Escape') {
    cancelReply();
  }
});

composerInput.addEventListener('input', () => {
  composerInput.style.height = 'auto';
  composerInput.style.height = Math.min(composerInput.scrollHeight, 160) + 'px';
});

let lastTypingSent = 0;
composerInput.addEventListener('input', () => {
  const now = performance.now();
  if (composerInput.value && now - lastTypingSent > 8000) {
    lastTypingSent = now;
    socket.emit('typing:start', { channelId: currentChannelId });
  }
});

// ---------- Token Manager ----------
const tokenModal = $('token-modal');
const tokenList = $('token-list');
const tokenNameInput = $('token-name-input');
const tokenValueInput = $('token-value-input');
const tokenVisibilityBtn = $('token-visibility-btn');
const tokenAddBtn = $('token-add-btn');
const tokenAddError = $('token-add-error');

tokensBtn.addEventListener('click', () => {
  tokenModal.classList.remove('hidden');
  loadTokens();
});

$('token-modal-close').addEventListener('click', () => {
  tokenModal.classList.add('hidden');
});

// Close modal on backdrop click
tokenModal.addEventListener('click', (e) => {
  if (e.target === tokenModal) tokenModal.classList.add('hidden');
});

// Toggle token visibility
tokenVisibilityBtn.addEventListener('click', () => {
  const isPassword = tokenValueInput.type === 'password';
  tokenValueInput.type = isPassword ? 'text' : 'password';
  tokenVisibilityBtn.textContent = isPassword ? '🙈' : '👁';
});

function showTokenError(msg) {
  tokenAddError.textContent = msg;
  tokenAddError.classList.remove('hidden');
}

function hideTokenError() {
  tokenAddError.classList.add('hidden');
}

async function loadTokens() {
  tokenList.innerHTML = '<div class="token-empty">Loading…</div>';
  try {
    const res = await fetch('/api/tokens');
    const data = await res.json();
    renderTokenList(data.tokens || []);
  } catch {
    tokenList.innerHTML = '<div class="token-empty">Failed to load tokens</div>';
  }
}

function renderTokenList(tokens) {
  if (!tokens.length) {
    tokenList.innerHTML = '<div class="token-empty">No tokens saved yet. Add one below.</div>';
    return;
  }

  tokenList.innerHTML = '';
  for (const t of tokens) {
    const row = document.createElement('div');
    row.className = 'token-row';
    row.innerHTML = `
      <div class="token-row-info">
        <div class="token-row-name">${esc(t.name)}</div>
        <div class="token-row-masked">${esc(t.maskedToken)}</div>
      </div>
      ${t.active ? '<span class="token-active-badge">Active</span>' : ''}
      ${!t.active ? `<button class="token-switch-btn" data-id="${esc(t.id)}">Switch</button>` : ''}
      <button class="token-delete-btn" data-id="${esc(t.id)}" title="Delete token">🗑</button>
    `;

    const switchBtn = row.querySelector('.token-switch-btn');
    if (switchBtn) {
      switchBtn.addEventListener('click', async () => {
        switchBtn.disabled = true;
        switchBtn.textContent = '…';
        try {
          const res = await fetch(`/api/tokens/${t.id}/activate`, { method: 'POST' });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            throw new Error(data.error || `HTTP ${res.status}`);
          }
          tokenModal.classList.add('hidden');
          statusDot.className = 'dot connecting';
          statusText.textContent = 'Switching bot…';
        } catch (err) {
          switchBtn.disabled = false;
          switchBtn.textContent = 'Switch';
          alert(`Failed to switch token: ${err.message}`);
        }
      });
    }

    const deleteBtn = row.querySelector('.token-delete-btn');
    deleteBtn.addEventListener('click', async () => {
      if (!confirm(`Delete token "${t.name}"?`)) return;
      try {
        const res = await fetch(`/api/tokens/${t.id}`, { method: 'DELETE' });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        loadTokens();
      } catch (err) {
        alert(`Failed to delete token: ${err.message}`);
      }
    });

    tokenList.appendChild(row);
  }
}

tokenAddBtn.addEventListener('click', async () => {
  hideTokenError();
  const name = tokenNameInput.value.trim();
  const token = tokenValueInput.value.trim();
  if (!name) return showTokenError('Please enter a name for this token.');
  if (!token) return showTokenError('Please paste the bot token.');

  tokenAddBtn.disabled = true;
  tokenAddBtn.textContent = 'Adding…';

  try {
    const res = await fetch('/api/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, token }),
    });
    const data = await res.json();
    if (data.error) {
      showTokenError(data.error);
    } else {
      tokenNameInput.value = '';
      tokenValueInput.value = '';
      tokenValueInput.type = 'password';
      tokenVisibilityBtn.textContent = '👁';
      renderTokenList(data.tokens || []);
    }
  } catch {
    showTokenError('Failed to save token. Please try again.');
  }

  tokenAddBtn.disabled = false;
  tokenAddBtn.textContent = 'Add Token';
});

// Allow Enter in name input to jump to token input
tokenNameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') tokenValueInput.focus();
});

// ---------- Socket events ----------
socket.on('connect', () => {
  statusDot.className = 'dot online';
  statusText.textContent = 'Connected';
});

socket.on('connect_error', (err) => {
  if (err.message === 'unauthorized') location.href = '/login';
});

socket.on('disconnect', () => {
  statusDot.className = 'dot offline';
  statusText.textContent = 'Disconnected — reconnecting…';
  liveBadge.classList.add('hidden');
});

socket.on('bot:connecting', () => {
  statusDot.className = 'dot connecting';
  statusText.textContent = 'Bot connecting…';
  botReady = false;
});

socket.on('bot:error', ({ message }) => {
  statusDot.className = 'dot offline';
  statusText.textContent = `Bot error: ${message}`;
});

let botReady = false;
socket.on('bot:ready', ({ tag, guilds: g, dms: d }) => {
  botReady = true;
  statusDot.className = 'dot online';
  statusText.textContent = `Bot: ${tag}`;
  guilds = g;
  if (d) dms = d;
  renderGuilds();
  if (!currentGuildId && guilds.length) selectGuild(guilds[0].id);
  else if (!currentGuildId) selectDMs();
});

socket.on('guilds:refresh', (g) => {
  guilds = g;
  renderGuilds();
});

socket.on('channels:refresh', ({ guildId, channels }) => {
  if (guildId === currentGuildId) renderChannels(channels);
});

socket.on('members:refresh', ({ guildId, groups }) => {
  if (guildId === currentGuildId) renderMembers(groups);
});

socket.on('message:new', (m) => {
  if (m.channelId !== currentChannelId) return;
  typingUsers.delete(m.author.displayName);
  renderTyping();
  addMessage(m);
});

socket.on('message:update', (m) => {
  if (m.channelId !== currentChannelId) return;
  const el = messagesEl.querySelector(`.msg[data-id="${m.id}"]`);
  if (!el) return;
  const content = el.querySelector('.msg-content');
  if (content) {
    content.innerHTML = formatContent(m.content);
    content.classList.add('edited');
    content.classList.toggle('emoji-only', isEmojiOnly(m.content));
  }
});

socket.on('message:delete', ({ id, channelId }) => {
  if (channelId !== currentChannelId) return;
  messagesEl.querySelector(`.msg[data-id="${id}"]`)?.remove();
});

socket.on('typing', ({ channelId, user }) => {
  if (channelId !== currentChannelId) return;
  clearTimeout(typingUsers.get(user));
  typingUsers.set(user, setTimeout(() => { typingUsers.delete(user); renderTyping(); }, 8000));
  renderTyping();
});

socket.on('dms:refresh', (list) => {
  dms = list || [];
  if (currentGuildId === 'DMS') renderDMs();
});

socket.on('channel:activity', ({ guildId, channelId }) => {
  if (channelId === currentChannelId) return;
  if (guildId ? guildId !== currentGuildId : currentGuildId !== 'DMS') return;
  const btn = channelList.querySelector(`.channel[data-id="${channelId}"]`);
  if (btn && !btn.querySelector('.ping')) {
    const dot = document.createElement('span');
    dot.className = 'ping';
    btn.appendChild(dot);
  }
});
