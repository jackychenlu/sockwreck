// The demo shop again, on a real Socket.IO server. Not part of the package.
//   node test/socketio-server.mjs [bug,bug,...]
import { createServer } from 'node:http';
import { Server } from 'socket.io';

const bugs = new Set((process.argv[2] ?? '').split(','));
const http = createServer();
const io = new Server(http, { pingInterval: 300, pingTimeout: 2000 });
const users = new Map();
const write = () => new Promise((r) => setTimeout(r, 5));
const shop = io.of('/shop');

shop.use((socket, next) => {
  const { user } = socket.handshake.auth;
  if (typeof user !== 'string' || !user) return next(new Error('who are you?'));
  socket.data.user = user;
  if (!users.has(user)) users.set(user, { gold: 100, orders: new Map() });
  next();
});
shop.on('connection', (socket) => {
  const me = users.get(socket.data.user);
  socket.join(socket.data.user);
  const ok = (f) => (typeof f === 'function' ? f : () => {});
  socket.on('gold', (reply) => ok(reply)({ gold: me.gold }));
  socket.on('buy', async (order, reply) => {
    if (typeof order !== 'object' || !order) return;
    // BUG crash: trusts what is in the order.
    if (!bugs.has('crash') && typeof order.item !== 'string') return ok(reply)({ error: 'bad order' });
    const item = order.item.toLowerCase();
    if (item !== 'potion' || typeof order.id !== 'string') return ok(reply)({ error: 'no such item' });
    if (!me.orders.has(order.id)) {
      // BUG double-charge: remembers the order only after the write.
      const work = (async () => { await write(); me.gold -= 10; return { ok: true }; })();
      if (bugs.has('double-charge')) await work;
      me.orders.set(order.id, work);
    }
    ok(reply)(await me.orders.get(order.id));
  });
  socket.on('dm', async (msg) => {
    if (typeof msg?.to !== 'string' || typeof msg.text !== 'string') return;
    // BUG leak: nobody is in the room, so everyone gets it.
    const there = (await shop.in(msg.to).fetchSockets()).length;
    if (there || !bugs.has('leak')) shop.to(msg.to).emit('dm', { text: msg.text });
    else shop.emit('dm', { text: msg.text });
  });
});
http.listen(Number(process.env.PORT), '127.0.0.1');
