'use strict';
const fs = require('node:fs');

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function json(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

function error(res, e) {
  if (!e.status) console.error('request failed', e.code || e.name);
  json(res, e.status || 503, { error: e.status ? e.message : 'Service unavailable' });
}

function read(req, max = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > max) {
        if (bytes - chunk.length <= max) reject(Object.assign(Error('Body too large'), { status: 413 }));
      } else chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function parse(body) {
  try { return JSON.parse(body); } catch { fail(400, 'Invalid JSON'); }
}

function listen(server, file) {
  fs.rmSync(file, { force: true });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(file, resolve);
  });
}
module.exports = { fail, json, error, read, parse, listen };
