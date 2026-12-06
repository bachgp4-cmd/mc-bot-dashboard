const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');
const mineflayer = require('mineflayer');
const { SocksClient } = require('socks');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 10000;
const CONFIG_FILE = path.join(__dirname, 'bot-config.json');

const DEFAULT_CONFIG = {
  host: 'kingmc.vn',
  port: 25565,
  username: '',
  password: '',
  version: '1.20.1',
  proxy: {
    enabled: false,
    host: '',
    port: '',
    userId: '',
    password: ''
  }
};

function loadPersistedConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        ...DEFAULT_CONFIG,
        ...parsed,
        proxy: {
          ...DEFAULT_CONFIG.proxy,
          ...(parsed.proxy || {})
        }
      };
    }
  } catch (e) {
    console.warn('Không thể đọc bot-config.json, dùng cấu hình mặc định:', e.message);
  }
  return { ...DEFAULT_CONFIG, proxy: { ...DEFAULT_CONFIG.proxy } };
}

function savePersistedConfig(cfg) {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {
    // Trên hệ thống file chỉ đọc vẫn giữ được trong RAM (lastSavedConfig)
  }
}

let lastSavedConfig = loadPersistedConfig();

let bot = null;
let isRunning = false;
let reconnectTimeout = null;
let statsInterval = null;
let currentWindow = null;
let hasLoggedIn = false;
let isOnline = false;
let currentStatusText = 'Đang ngắt kết nối';

// Kho proxy miễn phí đã gom từ các nguồn & danh sách đã random/thử (không trùng)
let proxyPool = [];
let usedProxies = new Set();

// Cờ kiểm soát hành động click menu tiếp theo
let expectedAction = null; // 'CLICK_24' hoặc 'RANDOM_0_9'
let activeSequenceTimeouts = [];

function clearAllSequenceTimeouts() {
  activeSequenceTimeouts.forEach(t => clearTimeout(t));
  activeSequenceTimeouts = [];
}

function parseWindowTitle(title) {
  if (!title) return 'Menu';
  if (typeof title === 'string') {
    try {
      const parsed = JSON.parse(title);
      if (parsed.text) return parsed.text;
      if (Array.isArray(parsed.extra)) {
        return parsed.extra.map(x => x.text || '').join('') || 'Menu';
      }
      return title;
    } catch {
      return title;
    }
  }
  if (typeof title === 'object' && typeof title.toString === 'function') {
    return title.toString() || 'Menu';
  }
  return 'Menu';
}

function normalizeHostPort(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^socks5:\/\//i, '');
  const parts = cleaned.split(':');
  if (parts.length !== 2) return null;
  const host = parts[0].trim();
  const port = Number(parts[1].trim());
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `${host}:${port}`;
}

async function fetchJsonWithTimeout(url, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(url, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function collectFreeProxiesFromWebs() {
  const found = new Set();
  const sources = [
    {
      name: 'ProxyScrape (VN, SG, HK)',
      load: async () => {
        const txt = await fetchTextWithTimeout('https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=5000&country=VN,SG,HK');
        return txt.split('\n').map(normalizeHostPort).filter(Boolean);
      }
    },
    {
      name: 'ProxyScrape (All SOCKS5)',
      load: async () => {
        const txt = await fetchTextWithTimeout('https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=5000');
        return txt.split('\n').map(normalizeHostPort).filter(Boolean);
      }
    },
    {
      name: 'GeoNode SOCKS5',
      load: async () => {
        const data = await fetchJsonWithTimeout('https://proxylist.geonode.com/api/proxy-list?protocols=socks5&limit=100&page=1&sort_by=lastChecked&sort_type=desc');
        const list = Array.isArray(data && data.data) ? data.data : [];
        return list.map(item => normalizeHostPort(`${item.ip}:${item.port}`)).filter(Boolean);
      }
    },
    {
      name: 'GitHub TheSpeedX SOCKS5',
      load: async () => {
        const txt = await fetchTextWithTimeout('https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt');
        return txt.split('\n').map(normalizeHostPort).filter(Boolean);
      }
    }
  ];

  for (const src of sources) {
    try {
      const items = await src.load();
      items.forEach(p => found.add(p));
      logToWeb(`🌐 Nguồn ${src.name}: lấy được ${items.length} proxy.`);
    } catch (err) {
      logToWeb(`⚠️ Nguồn ${src.name} lỗi: ${err.message}`);
    }
  }

  return Array.from(found);
}

app.get('/', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="vi">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Minecraft Bot Dashboard</title>
      <script src="/socket.io/socket.io.js"></script>
      <style>
        * { box-sizing: border-box; }
        body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background: #f5f5f5; color: #333; margin: 0; padding: 20px; }
        .container { max-width: 1050px; margin: 0 auto; background: #ffffff; padding: 25px; border-radius: 10px; box-shadow: 0 4px 15px rgba(0,0,0,0.1); border: 1px solid #ddd; }
        h2 { margin-top: 0; color: #2e7d32; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
        
        .config-box { background: #fafafa; border: 1px solid #ccc; padding: 15px; border-radius: 8px; margin-bottom: 15px; }
        .config-row { display: flex; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; }
        .config-group { flex: 1; min-width: 180px; }
        .config-group label { display: block; margin-bottom: 5px; font-weight: bold; font-size: 13px; color: #555; }
        .config-group input { width: 100%; padding: 10px; border-radius: 6px; border: 1px solid #ccc; background: #fff; color: #333; font-size: 14px; outline: none; }

        .proxy-box { margin-top: 12px; padding-top: 12px; border-top: 1px dashed #ccc; }
        .proxy-header { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; font-weight: bold; font-size: 13px; color: #0277bd; }
        .proxy-hint { font-size: 12px; color: #666; margin-top: 4px; }
        .btn-free-proxy { margin-top: 8px; background: #0288d1; padding: 8px 14px; font-size: 13px; }
        .btn-free-proxy:hover { background: #0277bd; }
        .btn-reset-proxy { margin-top: 8px; background: #6d4c41; padding: 8px 14px; font-size: 13px; }
        .btn-reset-proxy:hover { background: #5d4037; }

        .action-bar { display: flex; gap: 10px; margin-bottom: 15px; flex-wrap: wrap; }
        button { padding: 12px 20px; border: none; border-radius: 6px; color: white; cursor: pointer; font-weight: bold; font-size: 14px; transition: background 0.2s; }
        .btn-connect { background: #4caf50; }
        .btn-connect:hover { background: #45a049; }
        .btn-disconnect { background: #d32f2f; }
        .btn-disconnect:hover { background: #c62828; }

        .stats-bar { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 15px; }
        .stat-card { background: #f9f9f9; padding: 12px; border-radius: 6px; border-left: 4px solid #2e7d32; font-size: 13px; border: 1px solid #e0e0e0; }
        .stat-card b { color: #2e7d32; display: block; margin-top: 4px; font-size: 15px; font-family: monospace; }
        @media (max-width: 768px) { .stats-bar { grid-template-columns: 1fr 1fr; } }

        #guiContainer { background: #fafafa; border: 2px solid #2e7d32; border-radius: 8px; padding: 15px; margin-bottom: 15px; display: none; text-align: center; box-shadow: 0 4px 10px rgba(0,0,0,0.05); }
        #guiTitle { font-weight: bold; color: #333; margin-bottom: 10px; font-size: 15px; }
        .gui-grid { display: grid; grid-template-columns: repeat(9, 1fr); gap: 4px; max-width: 520px; margin: 0 auto; background: #c6c6c6; padding: 8px; border-radius: 6px; border: 2px solid #8b8b8b; }
        .gui-slot { background: #8b8b8b; border: 2px solid; border-color: #373737 #fff #fff #373737; height: 42px; display: flex; align-items: center; justify-content: center; font-size: 10px; cursor: pointer; border-radius: 2px; color: #fff; transition: background 0.15s; position: relative; overflow: hidden; }
        .gui-slot:hover { background: #8b8b8b88; border-color: #ffeb3b; }
        .slot-name { text-align: center; padding: 0 2px; word-break: break-all; line-height: 1.2; font-weight: bold; }
        .slot-count { position: absolute; bottom: 2px; right: 4px; font-size: 10px; color: #ffeb3b; font-weight: bold; background: rgba(0,0,0,0.6); padding: 0 2px; border-radius: 2px; }

        .dashboard-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 15px; }
        @media (max-width: 768px) { .dashboard-grid { grid-template-columns: 1fr; } }

        .panel { background: #fafafa; border: 1px solid #ccc; border-radius: 6px; padding: 10px; height: 260px; overflow-y: auto; font-family: 'Consolas', monospace; font-size: 13px; line-height: 1.4; white-space: pre-wrap; word-break: break-word; color: #333; }
        .panel-title { font-weight: bold; margin-bottom: 8px; color: #555; border-bottom: 1px solid #ddd; padding-bottom: 4px; }
        
        .log-entry { margin-bottom: 4px; border-bottom: 1px solid #eee; padding-bottom: 2px; color: #444; }
        .chat-entry { color: #00796b; margin-bottom: 4px; border-bottom: 1px solid #eee; padding-bottom: 2px; font-weight: 500; }

        .control-section { margin-top: 15px; background: #fafafa; padding: 15px; border-radius: 6px; display: flex; gap: 10px; border: 1px solid #ccc; }
        input[type="text"], input[type="password"] { flex: 1; padding: 12px; border-radius: 6px; border: 1px solid #ccc; background: #fff; color: #333; font-size: 14px; outline: none; }
        .btn-send { background: #0288d1; }
        .btn-send:hover { background: #0277bd; }
        .status-tag { font-size: 13px; background: #d32f2f; padding: 4px 10px; border-radius: 12px; color: #fff; }
      </style>
    </head>
    <body>
      <div class="container">
        <h2>
          <span>🤖 Minecraft Bot Dashboard</span>
          <span class="status-tag" id="statusTag">Đang ngắt kết nối</span>
        </h2>
        
        <div class="config-box">
          <div class="config-row">
            <div class="config-group">
              <label>Server Host:</label>
              <input type="text" id="inputHost" placeholder="kingmc.vn" />
            </div>
            <div class="config-group">
              <label>Tên Ingame (Username):</label>
              <input type="text" id="inputUsername" placeholder="Tên tài khoản Minecraft" />
            </div>
            <div class="config-group">
              <label>Mật khẩu Trong Game (/login):</label>
              <input type="password" id="inputPassword" placeholder="Mật khẩu /login" />
            </div>
          </div>

          <div class="proxy-box">
            <div class="proxy-header">
              <label style="cursor: pointer; display: flex; align-items: center; gap: 6px;">
                <input type="checkbox" id="useProxyCheckbox" /> Dùng SOCKS5 Proxy (vượt Anti-VPN khi chạy trên Cloud/Render)
              </label>
            </div>
            <div class="config-row">
              <div class="config-group">
                <label>Proxy Host (IP/Domain):</label>
                <input type="text" id="inputProxyHost" placeholder="123.45.67.89" />
              </div>
              <div class="config-group" style="max-width: 140px;">
                <label>Proxy Port:</label>
                <input type="text" id="inputProxyPort" placeholder="1080" />
              </div>
              <div class="config-group">
                <label>Proxy User (tùy chọn):</label>
                <input type="text" id="inputProxyUser" placeholder="Để trống nếu không có" />
              </div>
              <div class="config-group">
                <label>Proxy Pass (tùy chọn):</label>
                <input type="password" id="inputProxyPass" placeholder="Để trống nếu không có" />
              </div>
            </div>
            <div class="proxy-hint">💡 Random không trùng từ nhiều nguồn SOCKS5 miễn phí; khi dùng hết danh sách sẽ báo đã hết proxy.</div>
            <button type="button" class="btn-free-proxy" onclick="fetchFreeProxy()">🎲 Random SOCKS5 tiếp theo (không trùng)</button>
            <button type="button" class="btn-reset-proxy" onclick="resetProxyPool()">♻️ Tải lại danh sách proxy mới</button>
          </div>
        </div>

        <div class="action-bar">
          <button class="btn-connect" onclick="connectBot()">🟢 Kết Nối Bot</button>
          <button class="btn-disconnect" onclick="disconnectBot()">🔴 Ngắt Kết Nối Bot</button>
        </div>

        <div class="stats-bar">
          <div class="stat-card">Tọa độ (X, Y, Z)<b id="statCoords">X: --, Y: --, Z: --</b></div>
          <div class="stat-card">Máu (HP)<b id="statHealth">❤️ -- / 20</b></div>
          <div class="stat-card">Độ đói / No<b id="statFood">🍖 -- / 20</b></div>
          <div class="stat-card">Player gần nhất<b id="statNearest">Không có</b></div>
        </div>

        <div id="guiContainer">
          <div id="guiTitle">📋 Menu trong game</div>
          <div id="guiGrid" class="gui-grid"></div>
        </div>

        <div class="dashboard-grid">
          <div>
            <div class="panel-title">📜 Nhật ký hệ thống (Logs)</div>
            <div id="logs" class="panel"></div>
          </div>
          <div>
            <div class="panel-title">💬 Chat trong game</div>
            <div id="gameChat" class="panel"></div>
          </div>
        </div>

        <div class="control-section">
          <input type="text" id="cmdInput" placeholder="Nhập lệnh hoặc chat vào game..." onkeypress="handleKeyPress(event)" />
          <button class="btn-send" onclick="sendCommand()">Gửi lệnh</button>
        </div>
      </div>

      <script>
        const socket = io();
        const STORAGE_KEY = 'mc_bot_dashboard_config_v1';

        function collectFormConfig() {
          return {
            host: document.getElementById('inputHost').value.trim() || 'kingmc.vn',
            username: document.getElementById('inputUsername').value.trim(),
            password: document.getElementById('inputPassword').value,
            proxy: {
              enabled: document.getElementById('useProxyCheckbox').checked,
              host: document.getElementById('inputProxyHost').value.trim(),
              port: document.getElementById('inputProxyPort').value.trim(),
              userId: document.getElementById('inputProxyUser').value.trim(),
              password: document.getElementById('inputProxyPass').value
            }
          };
        }

        function applyConfigToForm(config) {
          if (!config) return;
          if (config.host !== undefined) document.getElementById('inputHost').value = config.host || 'kingmc.vn';
          if (config.username !== undefined) document.getElementById('inputUsername').value = config.username || '';
          if (config.password !== undefined) document.getElementById('inputPassword').value = config.password || '';
          if (config.proxy) {
            document.getElementById('useProxyCheckbox').checked = !!config.proxy.enabled;
            document.getElementById('inputProxyHost').value = config.proxy.host || '';
            document.getElementById('inputProxyPort').value = config.proxy.port || '';
            document.getElementById('inputProxyUser').value = config.proxy.userId || '';
            document.getElementById('inputProxyPass').value = config.proxy.password || '';
          }
        }

        function saveLocalConfig(config) {
          try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
          } catch (e) {}
        }

        function loadLocalConfig() {
          try {
            const raw = localStorage.getItem(STORAGE_KEY);
            return raw ? JSON.parse(raw) : null;
          } catch (e) {
            return null;
          }
        }

        [
          'inputHost', 'inputUsername', 'inputPassword',
          'useProxyCheckbox', 'inputProxyHost', 'inputProxyPort',
          'inputProxyUser', 'inputProxyPass'
        ].forEach((id) => {
          const el = document.getElementById(id);
          el.addEventListener('input', () => saveLocalConfig(collectFormConfig()));
          el.addEventListener('change', () => saveLocalConfig(collectFormConfig()));
        });

        window.addEventListener('DOMContentLoaded', () => {
          const localCfg = loadLocalConfig();
          if (localCfg) {
            applyConfigToForm(localCfg);
          }
          socket.emit('get_config');
          socket.emit('request_current_status');
        });

        socket.on('load_config', (config) => {
          const localCfg = loadLocalConfig();
          const merged = {
            ...(config || {}),
            host: (config && config.host) || (localCfg && localCfg.host) || 'kingmc.vn',
            username: (config && config.username) || (localCfg && localCfg.username) || '',
            password: (config && config.password) || (localCfg && localCfg.password) || '',
            proxy: {
              ...((config && config.proxy) || {}),
              ...((localCfg && localCfg.proxy) || {}),
              ...((config && config.proxy && config.proxy.host) ? {
                enabled: config.proxy.enabled,
                host: config.proxy.host,
                port: config.proxy.port,
                userId: config.proxy.userId,
                password: config.proxy.password
              } : {})
            }
          };
          applyConfigToForm(merged);
          saveLocalConfig(merged);
        });

        function fetchFreeProxy() {
          socket.emit('fetch_free_proxy');
        }

        function resetProxyPool() {
          socket.emit('reset_proxy_pool');
        }

        function connectBot() {
          const cfg = collectFormConfig();
          saveLocalConfig(cfg);

          if (!cfg.username || !cfg.password) {
            alert('Vui lòng nhập đầy đủ Username và Mật khẩu trong game!');
            return;
          }

          if (cfg.proxy.enabled && (!cfg.proxy.host || !cfg.proxy.port)) {
            alert('Vui lòng nhập đầy đủ Proxy Host và Proxy Port khi bật SOCKS5 Proxy!');
            return;
          }

          socket.emit('connect_bot', cfg);
        }

        function disconnectBot() {
          socket.emit('disconnect_bot');
        }

        socket.on('status_update', (data) => {
          const tag = document.getElementById('statusTag');
          tag.textContent = data.text;
          tag.style.background = data.online ? '#2e7d32' : '#d32f2f';
        });

        socket.on('stats_update', (data) => {
          document.getElementById('statCoords').textContent = data.coords;
          document.getElementById('statHealth').textContent = '❤️ ' + data.health + ' / 20';
          document.getElementById('statFood').textContent = '🍖 ' + data.food + ' / 20';
          document.getElementById('statNearest').textContent = data.nearest;
        });

        socket.on('log', (msg) => {
          const logsDiv = document.getElementById('logs');
          logsDiv.innerHTML += '<div class="log-entry">' + msg + '</div>';
          logsDiv.scrollTop = logsDiv.scrollHeight;
        });

        socket.on('chat_msg', (msg) => {
          const chatDiv = document.getElementById('gameChat');
          chatDiv.innerHTML += '<div class="chat-entry">' + msg + '</div>';
          chatDiv.scrollTop = chatDiv.scrollHeight;
        });

        socket.on('window_open', (data) => {
          const container = document.getElementById('guiContainer');
          const titleElem = document.getElementById('guiTitle');
          const gridElem = document.getElementById('guiGrid');
          
          container.style.display = 'block';
          titleElem.textContent = '📋 ' + data.title + ' (' + data.slots.length + ' ô)';
          gridElem.innerHTML = '';

          data.slots.forEach((item, index) => {
            const slot = document.createElement('div');
            slot.className = 'gui-slot';
            
            if (item) {
              let shortName = item.name.replace('minecraft:', '');
              slot.innerHTML = '<span class="slot-name">' + shortName + '</span>';
              if (item.count > 1) {
                const countBadge = document.createElement('span');
                countBadge.className = 'slot-count';
                countBadge.textContent = item.count;
                slot.appendChild(countBadge);
              }
              slot.title = item.displayName || item.name;
            } else {
              slot.style.opacity = '0.3';
            }

            slot.onclick = () => {
              socket.emit('click_slot', index);
            };

            gridElem.appendChild(slot);
          });
        });

        socket.on('window_close', () => {
          document.getElementById('guiContainer').style.display = 'none';
        });

        function sendCommand() {
          const input = document.getElementById('cmdInput');
          const message = input.value.trim();
          if (message) {
            socket.emit('send_command', message);
            input.value = '';
          }
        }

        function handleKeyPress(e) {
          if (e.key === 'Enter') sendCommand();
        }
      </script>
    </body>
    </html>
  `);
});

function logToWeb(msg) {
  const time = new Date().toLocaleTimeString('vi-VN');
  const formatted = '[' + time + '] ' + msg;
  console.log(formatted);
  io.emit('log', formatted);
}

function updateStatus(text, online) {
  currentStatusText = text;
  isOnline = online;
  io.emit('status_update', { text, online });
}

function sendStatsToWeb() {
  if (!bot || !bot.entity) return;

  const pos = bot.entity.position;
  const coords = 'X: ' + pos.x.toFixed(1) + ', Y: ' + pos.y.toFixed(1) + ', Z: ' + pos.z.toFixed(1);
  const health = bot.health !== undefined ? bot.health : 20;
  const food = bot.food !== undefined ? bot.food : 20;

  let nearestPlayer = "Không có";
  if (bot.players) {
    const players = Object.values(bot.players).filter(p => p.username !== bot.username && p.entity);
    if (players.length > 0) {
      let closest = players.reduce((prev, curr) => {
        const distPrev = prev.entity.position.distanceTo(bot.entity.position);
        const distCurr = curr.entity.position.distanceTo(bot.entity.position);
        return distCurr < distPrev ? curr : prev;
      });
      nearestPlayer = closest.username;
    }
  }

  io.emit('stats_update', { coords, health, food, nearest: nearestPlayer });
}

function startBot() {
  if (!isRunning) return;

  clearAllSequenceTimeouts();
  if (reconnectTimeout) {
    clearTimeout(reconnectTimeout);
    reconnectTimeout = null;
  }
  if (bot) {
    try { bot.removeAllListeners(); bot.quit(); } catch (e) {}
    bot = null;
  }
  if (statsInterval) clearInterval(statsInterval);
  hasLoggedIn = false;
  isOnline = false;
  expectedAction = null;
  io.emit('window_close');

  const proxy = lastSavedConfig.proxy;
  const useSocks = proxy && proxy.enabled && proxy.host && proxy.port;

  logToWeb(
    "🔄 Đang kết nối tới " +
    lastSavedConfig.host +
    " với tên " +
    lastSavedConfig.username +
    (useSocks ? ' qua SOCKS5 (' + proxy.host + ':' + proxy.port + ')...' : " (kết nối trực tiếp)...")
  );
  updateStatus('Đang kết nối...', false);

  const botOptions = {
    host: lastSavedConfig.host,
    port: lastSavedConfig.port || 25565,
    username: lastSavedConfig.username,
    version: lastSavedConfig.version,
    connectTimeout: 15000
  };

  if (useSocks) {
    const proxyConfig = {
      host: proxy.host,
      port: Number(proxy.port),
      type: 5
    };
    if (proxy.userId) proxyConfig.userId = proxy.userId;
    if (proxy.password) proxyConfig.password = proxy.password;

    botOptions.connect = (client) => {
      SocksClient.createConnection({
        proxy: proxyConfig,
        command: 'connect',
        destination: {
          host: lastSavedConfig.host,
          port: lastSavedConfig.port || 25565
        }
      }, (err, info) => {
        if (err) {
          client.emit('error', err);
          return;
        }
        client.setSocket(info.socket);
        client.emit('connect');
      });
    };
  }

  bot = mineflayer.createBot(botOptions);

  bot.on('login', () => {
    logToWeb("🔑 Đã bắt tay và login gói tin với server.");
  });

  bot.on('kicked', (reason, loggedIn) => {
    const reasonText = typeof reason === 'string' ? reason : JSON.stringify(reason);
    logToWeb("🚫 Bị kick (loggedIn=" + loggedIn + "): " + reasonText);
  });

  bot.on('message', (jsonMsg) => {
    const rawText = jsonMsg.toString().trim();
    if (rawText) {
      io.emit('chat_msg', rawText);
    }
  });

  bot.on('spawn', () => {
    isOnline = true;
    logToWeb("✅ Bot đã kết nối vào game thành công!");
    updateStatus('Đang hoạt động (Online)', true);

    if (statsInterval) clearInterval(statsInterval);
    statsInterval = setInterval(sendStatsToWeb, 1000);

    if (!hasLoggedIn) {
      hasLoggedIn = true;

      const t1 = setTimeout(() => {
        if (!isRunning || !bot || !isOnline) return;
        bot.chat('/login ' + lastSavedConfig.password);
        logToWeb("🔐 Đã gửi lệnh đăng nhập (/login) lần 1");

        const t2 = setTimeout(() => {
          if (!isRunning || !bot || !isOnline) return;
          bot.chat('/login ' + lastSavedConfig.password);
          logToWeb("🔐 Đã gửi lệnh đăng nhập (/login) lần 2");

          const t3 = setTimeout(() => {
            if (!isRunning || !bot || !isOnline) return;
            expectedAction = 'CLICK_24';
            bot.chat('/menu');
            logToWeb("📋 Đã gửi lệnh /menu");
          }, 4000);

          activeSequenceTimeouts.push(t3);
        }, 3000);

        activeSequenceTimeouts.push(t2);
      }, 5000);

      activeSequenceTimeouts.push(t1);
    }
  });

  bot.on('windowOpen', (window) => {
    currentWindow = window;
    const windowTitle = parseWindowTitle(window.title);

    logToWeb("📋 Đã mở GUI: " + windowTitle + " (" + window.slots.length + " ô)");

    const slotsData = window.slots.map(item => item ? { name: item.name, count: item.count, displayName: item.displayName } : null);
    io.emit('window_open', {
      title: windowTitle,
      slots: slotsData
    });

    if (expectedAction === 'CLICK_24') {
      expectedAction = null;
      const t4 = setTimeout(() => {
        if (!isRunning || !bot || !isOnline || currentWindow !== window) return;
        try {
          bot.clickWindow(24, 0, 0);
          logToWeb("👉 Đã tự động chọn slot 24 sau lệnh /menu");

          const t5 = setTimeout(() => {
            if (!isRunning || !bot || !isOnline) return;
            expectedAction = 'RANDOM_0_9';
            bot.chat('/afk');
            logToWeb("💬 Đã gửi lệnh /afk");
          }, 4000);

          activeSequenceTimeouts.push(t5);
        } catch (err) {
          logToWeb("⚠️ Lỗi click slot 24: " + err.message);
        }
      }, 3000);

      activeSequenceTimeouts.push(t4);
    } else if (expectedAction === 'RANDOM_0_9') {
      expectedAction = null;
      const t6 = setTimeout(() => {
        if (!isRunning || !bot || !isOnline || currentWindow !== window) return;
        try {
          const randomSlot = Math.floor(Math.random() * 10);
          bot.clickWindow(randomSlot, 0, 0);
          logToWeb("🎲 Đã chọn ngẫu nhiên slot thứ " + randomSlot + " sau lệnh /afk");
        } catch (err) {
          logToWeb("⚠️ Lỗi click slot ngẫu nhiên: " + err.message);
        }
      }, 1500);

      activeSequenceTimeouts.push(t6);
    }
  });

  bot.on('windowClose', () => {
    currentWindow = null;
    io.emit('window_close');
  });

  bot.on('end', (reason) => {
    logToWeb("⚠️ Bot bị ngắt kết nối do: " + reason);

    clearAllSequenceTimeouts();
    if (statsInterval) clearInterval(statsInterval);
    hasLoggedIn = false;
    isOnline = false;
    expectedAction = null;
    io.emit('window_close');
    updateStatus('Mất kết nối, chờ reconnect...', false);

    if (isRunning) {
      logToWeb("⏳ Tự động kết nối lại (reconnect) sau đúng 20 giây...");
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
      reconnectTimeout = setTimeout(() => {
        if (isRunning) {
          startBot();
        }
      }, 20000);
    }
  });

  bot.on('error', (err) => {
    logToWeb("❌ Lỗi Bot: " + err.message);
    clearAllSequenceTimeouts();
    isOnline = false;
    updateStatus('Lỗi kết nối', false);
  });
}

io.on('connection', (socket) => {
  socket.on('get_config', () => {
    socket.emit('load_config', lastSavedConfig);
  });

  socket.on('request_current_status', () => {
    socket.emit('status_update', { text: currentStatusText, online: isOnline });
  });

  socket.on('reset_proxy_pool', async () => {
    proxyPool = [];
    usedProxies.clear();
    logToWeb("♻️ Đã xóa bộ nhớ proxy cũ và đang tải lại từ các web...");
    proxyPool = await collectFreeProxiesFromWebs();
    logToWeb(`📦 Tổng cộng đã gom được ${proxyPool.length} SOCKS5 proxy duy nhất.`);
  });

  socket.on('fetch_free_proxy', async () => {
    if (proxyPool.length === 0) {
      logToWeb("🔍 Đang gom danh sách SOCKS5 miễn phí từ các web...");
      proxyPool = await collectFreeProxiesFromWebs();
      logToWeb(`📦 Đã gom được ${proxyPool.length} SOCKS5 proxy duy nhất.`);
    }

    const remaining = proxyPool.filter(p => !usedProxies.has(p));

    if (remaining.length === 0) {
      logToWeb(`🛑 Đã hết proxy! Đã thử/random toàn bộ ${proxyPool.length} proxy lấy được từ các web (không còn proxy nào chưa dùng). Bấm "Tải lại danh sách proxy mới" nếu muốn quét lại.`);
      return;
    }

    const picked = remaining[Math.floor(Math.random() * remaining.length)];
    usedProxies.add(picked);
    const [host, port] = picked.split(':');

    lastSavedConfig = {
      ...lastSavedConfig,
      proxy: {
        ...lastSavedConfig.proxy,
        enabled: true,
        host,
        port,
        userId: lastSavedConfig.proxy.userId || '',
        password: lastSavedConfig.proxy.password || ''
      }
    };
    savePersistedConfig(lastSavedConfig);

    io.emit('load_config', lastSavedConfig);
    logToWeb(`✅ Đã chọn proxy ${host}:${port} (đã dùng ${usedProxies.size}/${proxyPool.length}, còn ${remaining.length - 1} proxy).`);
  });

  socket.on('connect_bot', (data) => {
    if (data) {
      lastSavedConfig = {
        ...lastSavedConfig,
        host: (data.host && data.host.trim()) || lastSavedConfig.host || 'kingmc.vn',
        port: data.port || lastSavedConfig.port || 25565,
        username: data.username !== undefined ? data.username.trim() : lastSavedConfig.username,
        password: data.password !== undefined ? data.password : lastSavedConfig.password,
        proxy: data.proxy ? {
          enabled: !!data.proxy.enabled,
          host: data.proxy.host !== undefined ? data.proxy.host.trim() : '',
          port: data.proxy.port !== undefined ? String(data.proxy.port).trim() : '',
          userId: data.proxy.userId !== undefined ? data.proxy.userId.trim() : '',
          password: data.proxy.password !== undefined ? data.proxy.password : ''
        } : lastSavedConfig.proxy
      };
      savePersistedConfig(lastSavedConfig);
    }

    isRunning = true;
    startBot();
  });

  socket.on('disconnect_bot', () => {
    isRunning = false;
    clearAllSequenceTimeouts();
    if (reconnectTimeout) {
      clearTimeout(reconnectTimeout);
      reconnectTimeout = null;
    }
    if (statsInterval) clearInterval(statsInterval);
    if (bot) {
      try { bot.removeAllListeners(); bot.quit(); } catch (e) {}
      bot = null;
    }
    isOnline = false;
    io.emit('window_close');
    updateStatus('Đã ngắt kết nối thủ công', false);
    logToWeb("🛑 Bạn đã ngắt kết nối bot thủ công.");
  });

  socket.on('send_command', (cmd) => {
    if (bot && isRunning && isOnline) {
      const cleanCmd = cmd.trim().toLowerCase();
      if (cleanCmd === '/menu') {
        expectedAction = 'CLICK_24';
      } else if (cleanCmd === '/afk') {
        expectedAction = 'RANDOM_0_9';
      }
      bot.chat(cmd);
      logToWeb("📤 [Web gửi]: " + cmd);
    } else {
      socket.emit('log', "⚠️ Bot chưa kết nối!");
    }
  });

  socket.on('click_slot', (slotIndex) => {
    if (bot && currentWindow && isRunning && isOnline) {
      try {
        bot.clickWindow(slotIndex, 0, 0, (err) => {
          if (err) {
            logToWeb("⚠️ Lỗi click slot " + slotIndex + ": " + err.message);
          } else {
            logToWeb("👉 Bạn đã click thủ công vào slot số " + slotIndex);
          }
        });
      } catch (e) {
        logToWeb("⚠️ Không thể click slot: " + e.message);
      }
    } else {
      logToWeb("⚠️ Không có GUI nào đang mở hoặc bot chưa kết nối!");
    }
  });
});

server.listen(PORT, () => {
  console.log("Server Dashboard đang chạy hoàn hảo tại cổng " + PORT);
});
