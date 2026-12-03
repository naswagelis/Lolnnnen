const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 2;
// Папка для сохранения прогресса. На Render подключите постоянный диск и укажите DATA_DIR на него,
// иначе при перезапуске сервера прогресс комнат будет потерян.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'rooms.json');

// Три постоянные комнаты: они всегда существуют и не удаляются, даже когда пусты
const FIXED_ROOMS = [
  { code: 'EASY', name: 'Лёгкая', difficulty: 'normal' },
  { code: 'MEDIUM', name: 'Средняя', difficulty: 'hard' },
  { code: 'NIGHTMARE', name: 'Найтмар', difficulty: 'nightmare' }
];

const rooms = new Map();
let nextId = 1;

function loadSaved() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) || {};
  } catch (_) {
    return {};
  }
}

function saveRooms() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const out = {};
    for (const r of rooms.values()) out[r.code] = { progress: r.progress };
    fs.writeFileSync(DATA_FILE, JSON.stringify(out));
  } catch (e) {
    console.error('Не удалось сохранить комнаты:', e.message);
  }
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveRooms, 300);
}

function createFixedRooms() {
  const saved = loadSaved();
  for (const f of FIXED_ROOMS) {
    const prog = (saved[f.code] && saved[f.code].progress) || { defeated: [], godIndex: 0 };
    rooms.set(f.code, {
      code: f.code,
      name: f.name,
      difficulty: f.difficulty,
      host: f.name,
      max: MAX_PLAYERS,
      boss: null,
      bossHp: null,
      progress: prog,
      players: new Map()
    });
  }
}
createFixedRooms();

const server = http.createServer((req, res) => {
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(JSON.stringify({ ok: true, service: 'torvin-relay', rooms: rooms.size }));
});

const wss = new WebSocketServer({ server });

function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function broadcast(room, obj, excludeId = null) {
  for (const [pid, p] of room.players.entries()) {
    if (pid !== excludeId) send(p.ws, obj);
  }
}

function roomSummary(room) {
  return {
    code: room.code,
    name: room.name,
    difficulty: room.difficulty,
    host: room.name,
    count: room.players.size,
    max: room.max,
    boss: room.boss || null
  };
}

function leaveRoom(client) {
  const code = client.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  client.roomCode = null;
  if (!room) return;

  room.players.delete(client.id);
  broadcast(room, { t: 'playerLeft', id: client.id });

  // Постоянные комнаты не удаляются; текущий бой сбрасывается, прогресс остаётся
  if (room.players.size === 0) {
    room.boss = null;
    room.bossHp = null;
  }
}

wss.on('connection', (ws) => {
  const client = {
    id: 'p_' + (nextId++),
    name: 'Торвин',
    ws,
    roomCode: null
  };

  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(String(raw));
    } catch (_) {
      return send(ws, { t: 'error', msg: 'Некорректный JSON' });
    }
    if (!m || typeof m.t !== 'string') return;

    if (m.t === 'ping') {
      return send(ws, { t: 'pong' });
    }

    if (m.t === 'list') {
      const list = FIXED_ROOMS.map((f) => roomSummary(rooms.get(f.code)));
      return send(ws, { t: 'rooms', rooms: list });
    }

    // Создание своих комнат отключено: есть только три постоянные
    if (m.t === 'create') {
      return send(ws, { t: 'error', msg: 'Доступны только три комнаты: Лёгкая, Средняя, Найтмар' });
    }

    if (m.t === 'join') {
      const code = String(m.room || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        return send(ws, { t: 'error', msg: 'Комната не найдена' });
      }
      if (room.players.size >= room.max) {
        return send(ws, { t: 'error', msg: 'Комната уже заполнена' });
      }
      leaveRoom(client);
      const nick = String(m.name || 'Торвин').trim().slice(0, 16) || 'Торвин';
      client.name = nick;

      const existingPlayers = [...room.players.values()].map((p) => ({
        id: p.id,
        name: p.name
      }));

      room.players.set(client.id, { id: client.id, name: nick, ws, state: null });
      client.roomCode = code;

      broadcast(room, { t: 'playerJoined', id: client.id, name: nick }, client.id);

      send(ws, {
        t: 'joined',
        room: code,
        you: client.id,
        slot: room.players.size,
        players: existingPlayers,
        difficulty: room.difficulty,
        progress: room.progress,
        activeBoss: room.boss,
        bossHp: room.bossHp
      });

      for (const p of room.players.values()) {
        if (p.id !== client.id && p.state) {
          send(ws, { t: 'state', id: p.id, state: p.state });
        }
      }
      return;
    }

    if (m.t === 'leave') {
      leaveRoom(client);
      return;
    }

    if (!client.roomCode) return;
    const room = rooms.get(client.roomCode);
    if (!room) return;
    const mePlayer = room.players.get(client.id);
    if (!mePlayer) return;

    if (m.t === 'state') {
      const st = {
        x: Number(m.x) || 0,
        y: Number(m.y) || 0,
        z: Number(m.z) || 0,
        face: Number(m.face) || 0,
        hp: Number(m.hp) || 0,
        anim: String(m.anim || 'idle')
      };
      mePlayer.state = st;
      broadcast(room, { t: 'state', id: client.id, state: st }, client.id);
      if (st.hp <= 0) {
        broadcast(room, { t: 'playerDown', id: client.id }, client.id);
      }
      return;
    }

    // Прогресс боссов комнаты: сохраняем, чтобы он не терялся
    if (m.t === 'progress') {
      const defeated = Array.isArray(m.defeated)
        ? m.defeated.map((g) => String(g).slice(0, 20)).slice(0, 12)
        : [];
      const godIndex = Math.max(0, Math.min(12, Number(m.godIndex) || 0));
      room.progress = { defeated, godIndex };
      scheduleSave();
      return;
    }

    if (m.t === 'bossStart') {
      const god = String(m.god || '').trim();
      if (!god) return;
      room.boss = god;
      room.bossHp = Number(m.hp) > 0 ? Number(m.hp) : null;
      broadcast(room, { t: 'bossStart', god, hp: room.bossHp, by: client.id });
      return;
    }

    if (m.t === 'bossDown') {
      const god = String(m.god || room.boss || '').trim();
      if (!god) return;
      room.boss = null;
      room.bossHp = null;
      broadcast(room, { t: 'bossDown', god, by: client.id }, client.id);
      return;
    }

    if (m.t === 'bossHit') {
      const god = String(m.god || room.boss || '').trim();
      const dmg = Math.max(0, Number(m.dmg) || 0);
      if (!god || dmg <= 0) return;
      if (typeof room.bossHp === 'number') {
        room.bossHp = Math.max(0, room.bossHp - dmg);
        broadcast(room, { t: 'bossHp', god, hp: room.bossHp, by: client.id });
        if (room.bossHp <= 0) {
          broadcast(room, { t: 'bossDown', god });
          room.boss = null;
          room.bossHp = null;
        }
      } else {
        broadcast(room, { t: 'bossHit', god, dmg, by: client.id }, client.id);
      }
      return;
    }

    if (m.t === 'fx') {
      broadcast(room, {
        t: 'fx',
        k: String(m.k || ''),
        x: Number(m.x) || 0,
        z: Number(m.z) || 0,
        f: Number(m.f) || 0,
        kind: String(m.kind || 'light'),
        by: client.id
      }, client.id);
      return;
    }
  });

  ws.on('close', () => {
    leaveRoom(client);
  });
});

process.on('SIGTERM', () => { saveRooms(); process.exit(0); });
process.on('SIGINT', () => { saveRooms(); process.exit(0); });

server.listen(PORT, () => {
  console.log('Torvin WebSocket relay listening on port', PORT);
});
            
