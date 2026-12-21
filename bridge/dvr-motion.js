#!/usr/bin/env node
// Listens to the Intelbras/Dahua DVR event stream (eventManager.cgi attach) and turns each
// channel's motion into ONVIF motion on the matching virtual camera of the patched onvif-server
// (POST /motion/<name>?state=on|off). No dependencies beyond Node itself.
//
// Settings come from the environment (see dvr-motion.conf.example):
//   DVR_HOST, DVR_PORT (80), DVR_USER, DVR_PASS
//   DVR_CODES   event codes that count as motion (VideoMotion)
//   CAMERAS     "1:cam1 2:cam2 ..." DVR channel (1-based) -> onvif-server camera name
//   MOTION_URL  http://127.0.0.1:8099   MOTION_TOKEN_FILE /opt/onvif-server/motion.token
//   DEBUG=1     log every event line
'use strict';
const http = require('http');
const fs = require('fs');

const env = process.env;
const DVR_HOST = env.DVR_HOST;
const DVR_PORT = parseInt(env.DVR_PORT || '80', 10);
const CODES = (env.DVR_CODES || 'VideoMotion').split(',').map((s) => s.trim()).filter(Boolean);
const MOTION_URL = (env.MOTION_URL || 'http://127.0.0.1:8099').replace(/\/$/, '');
const TOKEN_FILE = env.MOTION_TOKEN_FILE || '/opt/onvif-server/motion.token';
const DEBUG = env.DEBUG === '1';
const HEARTBEAT_S = 5;
const STALL_MS = 30000;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const debug = (...a) => DEBUG && log(...a);

if (!DVR_HOST || !env.DVR_USER || !env.DVR_PASS || !env.CAMERAS) {
  console.error('DVR_HOST, DVR_USER, DVR_PASS and CAMERAS must be set');
  process.exit(2);
}

// DVR event "index" is the channel minus one.
const cameras = new Map();
for (const pair of env.CAMERAS.trim().split(/\s+/)) {
  const [ch, name] = pair.split(':');
  if (!ch || !name) { console.error(`Bad CAMERAS entry: ${pair}`); process.exit(2); }
  cameras.set(parseInt(ch, 10) - 1, name);
}

const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
const auth = 'Basic ' + Buffer.from(`${env.DVR_USER}:${env.DVR_PASS}`).toString('base64');

// Per channel: the set of codes currently active. Motion is on while the set is not empty.
const active = new Map();

function setMotion(name, on) {
  const req = http.request(`${MOTION_URL}/motion/${encodeURIComponent(name)}?state=${on ? 'on' : 'off'}`, {
    method: 'POST', timeout: 5000, headers: { Authorization: `Bearer ${token}` },
  }, (res) => {
    res.resume();
    if (res.statusCode !== 200) log(`motion API ${res.statusCode} for ${name}`);
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', (e) => log(`motion API error for ${name}: ${e.message}`));
  req.end();
}

function handleEvent(code, action, index) {
  const name = cameras.get(index);
  if (!name) { debug(`ignored ${code} ${action} index=${index} (no camera)`); return; }
  const codes = active.get(index) || new Set();
  const wasOn = codes.size > 0;
  if (action === 'Start') codes.add(code);
  else if (action === 'Stop') codes.delete(code);
  else return; // Pulse and others carry no state change
  active.set(index, codes);
  const isOn = codes.size > 0;
  if (isOn !== wasOn) {
    log(`${name} (ch ${index + 1}) motion ${isOn ? 'on' : 'off'} [${code} ${action}]`);
    setMotion(name, isOn);
  }
}

function clearAll() {
  for (const [index, codes] of active) {
    if (codes.size) { codes.clear(); setMotion(cameras.get(index), false); }
  }
}

const EVENT_RE = /Code=(\w+);action=(\w+);index=(\d+)/g;

function connect() {
  const path = `/cgi-bin/eventManager.cgi?action=attach&codes=[${CODES.join(',')}]&heartbeat=${HEARTBEAT_S}`;
  log(`connecting to ${DVR_HOST}:${DVR_PORT} for ${CODES.join(',')}`);
  let buf = '';
  let stall;
  const req = http.get({ host: DVR_HOST, port: DVR_PORT, path, headers: { Authorization: auth } }, (res) => {
    if (res.statusCode !== 200) {
      log(`DVR answered ${res.statusCode}${res.statusCode === 401 ? ' (check user/password)' : ''}`);
      res.resume();
      return;
    }
    log('connected, waiting for events');
    const kick = () => { clearTimeout(stall); stall = setTimeout(() => req.destroy(new Error('no data or heartbeat')), STALL_MS); };
    kick();
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      kick();
      buf += chunk;
      let m, last = 0;
      EVENT_RE.lastIndex = 0;
      while ((m = EVENT_RE.exec(buf))) {
        debug(`event ${m[0]}`);
        handleEvent(m[1], m[2], parseInt(m[3], 10));
        last = EVENT_RE.lastIndex;
      }
      buf = buf.slice(last);
      if (buf.length > 65536) buf = buf.slice(-4096);
    });
  });
  req.on('error', (e) => log(`DVR connection error: ${e.message}`));
  req.on('close', () => {
    clearTimeout(stall);
    clearAll();
    log('disconnected, retrying in 5 s');
    setTimeout(connect, 5000);
  });
}

process.on('SIGTERM', () => { clearAll(); setTimeout(() => process.exit(0), 500); });
connect();
