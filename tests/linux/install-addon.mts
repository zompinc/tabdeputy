// Loads an unpacked extension into Firefox as a temporary add-on over WebDriver
// BiDi (webExtension.install), then keeps the session open until killed.
const [path] = process.argv.slice(2);
let socket;
for (let attempt = 0; ; attempt += 1) {
  try {
    socket = await new Promise((resolve, reject) => {
      const ws = new WebSocket("ws://127.0.0.1:9222/session");
      ws.onopen = () => resolve(ws);
      ws.onerror = reject;
    });
    break;
  } catch (e) {
    if (attempt > 60) throw e;
    await new Promise((r) => setTimeout(r, 500));
  }
}
let next = 1;
const waiting = new Map();
socket.onmessage = (event) => {
  const message = JSON.parse(event.data);
  waiting.get(message.id)?.(message);
};
const send = (method, params) =>
  new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, (m) =>
      m.type === "error"
        ? reject(new Error(`${method}: ${m.error} ${m.message}`))
        : resolve(m.result),
    );
    socket.send(JSON.stringify({ id, method, params }));
  });
await send("session.new", { capabilities: {} });
const installed = await send("webExtension.install", {
  extensionData: { type: "path", path },
});
console.log(`installed ${installed.extension}`);
setInterval(() => {}, 1 << 30);
