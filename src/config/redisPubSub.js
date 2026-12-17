
const { createClient } = require('redis');

if (!process.env.REDIS_URL) {
  throw new Error('REDIS_URL is required.');
}

function createPubSubClient() {
  const client = createClient({ url: process.env.REDIS_URL });
  client.on('error', (err) => console.error('[game-service] Redis pub/sub error:', err));
  return client;
}

module.exports = { createPubSubClient };
