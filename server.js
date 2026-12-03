const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 2;

const server = http.createServer((req, res) => {
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(JSON.stringify({ ok: true, service: 'torvin-relay', rooms: rooms.size }));
});

const wss = new WebSocketServer({ server });

// roomCode -> { code, host, max, boss, bossHp, players: Map<id, { id, name, ws, state }> }
const rooms = new Map();
let nextId = 1;

function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? makeCode() : code;
}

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
    host: room.host,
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

  if (room.players.size === 0) {
    rooms.delete(code);
  } else {
    const first = room.players.values().next().value;
    if (first) room.host = first.name;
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
      const list = [...rooms.values()].map(roomSummary);
      return send(ws, { t: 'rooms', rooms: list });
    }

    if (m.t === 'create') {
      leaveRoom(client);
      const nick = String(m.name || 'Торвин').trim().slice(0, 16) || 'Торвин';
      client.name = nick;
      const code = makeCode();
      const room = {
        code,
        host: nick,
        max: MAX_PLAYERS,
        boss: null,
        bossHp: null,
        players: new Map()
      };
      room.players.set(client.id, { id: client.id, name: nick, ws, state: null });
      client.roomCode = code;
      rooms.set(code, room);

      return send(ws, {
        t: 'joined',
        room: code,
        you: client.id,
        slot: 1,
        players: [],
        activeBoss: room.boss,
        bossHp: room.bossHp
      });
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

    if (m.t === 'bossStart') {
      const god = String(m.god || '').trim();
      if (!god) return;
      if (!room.boss) {
        room.boss = god;
        room.bossHp = Number(m.hp) > 0 ? Number(m.hp) : null;
      }
      broadcast(room, { t: 'bossStart', god: room.boss, hp: room.bossHp, by: client.id });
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
  });

  ws.on('close', () => {
    leaveRoom(client);
  });
});

server.listen(PORT, () => {
  console.log('Torvin WebSocket relay listening on port', PORT);
});
