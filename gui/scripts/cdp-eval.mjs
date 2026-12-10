// 在 Electron 渲染页执行一段 JavaScript（经 Chrome DevTools 协议），供安装冒烟测试使用。
// 用法: node scripts/cdp-eval.mjs <调试端口> <表达式> [等待页面秒数]
const [port, expression, waitSeconds = '60'] = process.argv.slice(2);
if (!port || !expression) {
  console.error('用法: node scripts/cdp-eval.mjs <port> <expression> [waitSeconds]');
  process.exit(2);
}

const deadline = Date.now() + Number(waitSeconds) * 1000;
let page = null;
while (!page && Date.now() < deadline) {
  try {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    page = targets.find(target => target.type === 'page' && target.webSocketDebuggerUrl);
  } catch { /* 调试端口尚未就绪 */ }
  if (!page) await new Promise(resolve => setTimeout(resolve, 1000));
}
if (!page) {
  console.error(`调试端口 ${port} 上 ${waitSeconds} 秒内没有页面`);
  process.exit(1);
}

const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve);
  socket.addEventListener('error', reject);
});
const result = await new Promise(resolve => {
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id === 1) resolve(message);
  });
  socket.send(JSON.stringify({
    id: 1,
    method: 'Runtime.evaluate',
    params: { expression, returnByValue: true, awaitPromise: true },
  }));
});
socket.close();
if (result.result?.exceptionDetails) {
  console.error(JSON.stringify(result.result.exceptionDetails));
  process.exit(1);
}
console.log(JSON.stringify(result.result?.result?.value ?? null));
