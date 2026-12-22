// A tiny shop-and-chat WebSocket server with bugs left in on purpose.
//
//   node demo/server.mjs                     all bugs on
//   node demo/server.mjs --bugs none         every bug fixed
//   node demo/server.mjs --bugs leak,crash   only the ones you name
//
// It listens on 127.0.0.1 only. Never deploy it.
import { WebSocketServer } from 'ws';

export const ALL_BUGS = ['double-charge', 'overspend', 'negative', 'leak', 'crash', 'crash-order'];

const arg = process.argv.indexOf('--bugs');
const wanted = arg === -1 ? 'all' : process.argv[arg + 1] ?? 'all';
const bugs = new Set(wanted === 'all' ? ALL_BUGS : wanted === 'none' ? [] : wanted.split(','));
for (const b of bugs) if (!ALL_BUGS.includes(b)) throw new Error(`unknown bug "${b}"`);

const PRICES = { sword: 60, potion: 10 };
const users = new Map(); // name -> { balance, orders: Map<requestId, Promise<reply>> }
const online = new Map(); // name -> Set<socket>
const database = () => new Promise((r) => setTimeout(r, 5)); // pretend write

const port = Number(process.env.PORT ?? 4100);
const wss = new WebSocketServer({ host: '127.0.0.1', port }, () => console.log(`demo server on ${port}`));

wss.on('connection', (socket) => {
  const session = { user: null, reserved: null };
  const reply = (msg) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(msg));

  socket.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return reply({ type: 'error', reason: 'not JSON' });
    }
    if (msg === null || typeof msg !== 'object') return reply({ type: 'error', reason: 'not an object' });
    if (msg.type === 'ping') return reply({ type: 'pong' });
    if (msg.type === 'login') {
      if (typeof msg.user !== 'string' || !msg.user) return reply({ type: 'error', reason: 'bad user' });
      session.user = msg.user;
      if (!users.has(msg.user)) users.set(msg.user, { balance: 100, orders: new Map() });
      if (!online.has(msg.user)) online.set(msg.user, new Set());
      online.get(msg.user).add(socket);
      return reply({ type: 'welcome', user: msg.user });
    }
    if (!session.user) return reply({ type: 'error', reason: 'log in first' });
    const user = users.get(session.user);

    switch (msg.type) {
      case 'balance':
        return reply({ type: 'balance', amount: user.balance });
      case 'buy':
        return reply(await buy(user, msg));
      case 'dm':
        return dm(session, msg, reply);
      case 'reserve':
        if (!Object.hasOwn(PRICES, msg.item)) return reply({ type: 'error', reason: 'no such item' });
        session.reserved = { item: msg.item };
        return reply({ type: 'reserved', item: msg.item });
      case 'confirm':
        // BUG crash-order: assumes "reserve" always came first.
        if (!bugs.has('crash-order') && !session.reserved) return reply({ type: 'error', reason: 'nothing reserved' });
        reply({ type: 'confirmed', item: session.reserved.item });
        session.reserved = null;
        return;
      default:
        return reply({ type: 'error', reason: 'unknown type' });
    }
  });

  socket.on('close', () => session.user && online.get(session.user)?.delete(socket));
  socket.on('error', () => {});
});

async function buy(user, msg) {
  // BUG crash: trusts the type of "item". The throw is in an async handler,
  // so nothing catches it and Node exits.
  if (!bugs.has('crash') && typeof msg.item !== 'string') return { type: 'error', reason: 'bad item' };
  const item = msg.item.toLowerCase();
  if (!Object.hasOwn(PRICES, item)) return { type: 'error', reason: 'no such item' };
  if (typeof msg.requestId !== 'string') return { type: 'error', reason: 'bad requestId' };

  const quantity = msg.quantity ?? 1;
  // BUG negative: buying -1 swords pays you.
  const okQuantity = Number.isInteger(quantity) && quantity <= 99 && (bugs.has('negative') || quantity > 0);
  if (!okQuantity) return { type: 'error', reason: 'bad quantity' };

  if (user.orders.has(msg.requestId)) return user.orders.get(msg.requestId);
  if (bugs.has('double-charge')) {
    // BUG double-charge: the requestId is only remembered after the write, so a
    // second copy that arrives during the write is charged again.
    const result = await charge(user, item, quantity, msg.requestId);
    user.orders.set(msg.requestId, Promise.resolve(result));
    return result;
  }
  const pending = charge(user, item, quantity, msg.requestId);
  user.orders.set(msg.requestId, pending);
  return pending;
}

async function charge(user, item, quantity, requestId) {
  const cost = PRICES[item] * quantity;
  if (user.balance < cost) return { type: 'error', reason: 'not enough gold', requestId };
  if (bugs.has('overspend')) {
    // BUG overspend: the check above and the deduction below are separated by an await.
    await database();
    user.balance -= cost;
  } else {
    user.balance -= cost;
    await database();
  }
  return { type: 'bought', item, quantity, requestId };
}

function dm(session, msg, reply) {
  if (typeof msg.to !== 'string' || typeof msg.text !== 'string') return reply({ type: 'error', reason: 'bad dm' });
  const out = JSON.stringify({ type: 'dm', from: session.user, text: msg.text });
  const targets = online.get(msg.to);
  if (targets?.size) {
    for (const s of targets) s.send(out);
  } else if (bugs.has('leak')) {
    // BUG leak: the recipient is offline, so "deliver to the room instead".
    for (const s of wss.clients) if (s.readyState === s.OPEN) s.send(out);
  }
  reply({ type: 'sent' });
}
