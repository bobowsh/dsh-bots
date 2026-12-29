// Fake sandbox host used by the process-hygiene self-test (DBOTS-155).
// It listens on the port given as argv[2] and keeps a child process around, so the reaper can
// be tested for "the whole tree goes, not only the parent".
// argv: node selftest-fake-host.cjs <port> [label]
const net = require('node:net');
const { spawn } = require('node:child_process');

const port = Number(process.argv[2] || 0);
const label = process.argv[3] || 'fake-host';
if (!port) {
  console.error('usage: node selftest-fake-host.cjs <port> [label]');
  process.exit(2);
}

// child: proves the reaper stops the tree and not only the listener
const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1e6)'], { stdio: 'ignore' });

const server = net.createServer((socket) => socket.end('ok\n'));
server.listen(port, '127.0.0.1', () => {
  console.log(`${label} listening on ${port} pid=${process.pid} child=${child.pid}`);
});

const stop = () => { try { child.kill(); } catch {} try { server.close(); } catch {} process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
