# Discord Live Viewer

A dynamic website that shows a Discord server's channels and chats **live**, using a Discord bot + WebSockets.

## Features

- 🖥️ Discord-style dark UI (server bar, channel list, chat pane)
- ⚡ Real-time messages via Socket.IO (new / edited / deleted)
- ⌨️ Live "user is typing…" indicators
- 🔴 Unread activity dots on other channels
- 🖼️ Image attachments, file links, basic embeds & markdown
- 📜 Loads last 50 messages when you open a channel
- 🔄 Channel/server lists update automatically when they change on Discord

## Setup

### 1. Create a Discord bot

1. Go to https://discord.com/developers/applications → **New Application**
2. **Bot** tab → **Reset Token** → copy the token
3. On the same Bot tab, enable **Privileged Gateway Intents**:
   - ✅ **Message Content Intent** (required to read message text)
   - ✅ **Server Members Intent** (recommended, for display names)
4. **OAuth2 → URL Generator**: check `bot` scope, then permissions
   **View Channels** and **Read Message History**. Open the generated URL
   and invite the bot to your server.

### 2. Configure & run

```bash
npm install
copy .env.example .env    # then paste your token into .env
npm start
```

Open **http://localhost:3000** — pick a server, click a channel, and watch chats stream in live.

### .env options

| Variable        | Description                                              |
|-----------------|----------------------------------------------------------|
| `DISCORD_TOKEN` | Your bot token (required)                                |
| `GUILD_ID`      | Optional — show only this one server                     |
| `PORT`          | Web port (default 3000)                                  |

## ⚠️ Privacy note

Anyone who can open this website sees every channel the **bot** can read.
Only run it locally or behind authentication, and only on servers where
you have permission to mirror the chat.
