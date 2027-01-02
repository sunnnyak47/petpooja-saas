/**
 * @fileoverview Routes HTTP upgrades for one path to a raw WebSocket server,
 * leaving every other path (notably /socket.io/) to its own handler.
 * @module socket/upgradeRouter
 */

/**
 * Hands upgrades for `path` to `wss`; ignores all other upgrades.
 * @param {import('http').Server} server
 * @param {import('ws').WebSocketServer} wss - created with { noServer: true }
 * @param {string} path - exact pathname, e.g. '/ws'
 * @returns {void}
 */
function routeUpgrades(server, wss, path) {
  server.on('upgrade', (req, socket, head) => {
    const pathname = String(req.url || '').split('?')[0];
    if (pathname !== path) return;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
}

module.exports = { routeUpgrades };
