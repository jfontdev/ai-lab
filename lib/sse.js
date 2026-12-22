const { once } = require('node:events');

function frameSse(data, event) {
  const lines = String(data).split(/\r\n|\r|\n/).map(line => `data: ${line}\n`).join('');
  return `${event ? `event: ${event}\n` : ''}${lines}\n`;
}

async function writeSse(response, data, event, signal) {
  signal.throwIfAborted();
  if (!response.write(frameSse(data, event))) {
    await once(response, 'drain', { signal });
  }
}

module.exports = { frameSse, writeSse };
