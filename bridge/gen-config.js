#!/usr/bin/env node
// Builds the configuration for every channel of a Dahua/Intelbras DVR: the go2rtc streams, the
// onvif-server cameras, the dvr-motion channel list and the Proxmox commands that give each
// camera its own network interface. Channel names, resolutions and the DVR's identity are read
// from the DVR itself.
//
// Run on the host, with the DVR settings of /etc/conf.d/dvr-motion in the environment:
//   . /etc/conf.d/dvr-motion && node bridge/gen-config.js [--channels 1-14] [--single-stream]
//       [--keyframe 0.5] [--reencode 7] [--write]
// Each camera gets a high quality stream (the DVR's main stream) and, like a UniFi camera, a
// small 640x360 low quality one from the DVR's sub stream, both re-encoded to square-pixel 16:9
// when needed. --single-stream offers the high quality stream twice instead.
// The DVR is also set up so the streams never change under Protect's feet: the motion and alarm
// encode profiles match the normal one (H.264, same rate), keyframes once a second on copied
// streams, and the sub stream at 512 kb/s.
// Without --write it prints what it would write. With --write it replaces /opt/go2rtc.yaml,
// /opt/onvif-server/config.yaml and the CAMERAS line of /etc/conf.d/dvr-motion (after a backup).
//
// Cameras already in config.yaml keep their MAC, UUID and ports, so Protect keeps them adopted.
// New camera N gets MAC aa:bb:cc:00:30:NN, IP <prefix>.2NN on interface eth<N-1>.
'use strict';
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const path = require('path');

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const WRITE = args.includes('--write');
const SINGLE = args.includes('--single-stream'); // offer HQ only (no low quality stream)
// Seconds between keyframes. Protect can only start playback on a keyframe, so shorter makes
// scrubbing (backwards above all) smoother at the cost of some bitrate.
const KEYFRAME = Number(opt('--keyframe', '0.5'));
const gop = (fps) => Math.max(1, Math.round(fps * KEYFRAME));
// Constant quality for the GPU encoder. Intel's VBR undershoots badly (a 3 Mb/s target gave
// 0.5 Mb/s at dusk, from a 2 Mb/s source, and the picture fell apart); CQP spends what each scene
// needs. qp 28 keeps the DVR's detail at about 1.5x the source bitrate.
const QP_HQ = Number(opt('--qp', process.env.QP_HQ || '28'));
const QP_LQ = Number(opt('--qp-lq', process.env.QP_LQ || '28'));
// Low quality stream size. Protect shows it in multi-view, on phones in auto quality and in LQ
// playback; 960x540 is clearly sharper than 640x360 without matching the 720p channels' HQ.
const [LQ_W, LQ_H] = opt('--lq', process.env.LQ_SIZE || '960x540').split('x').map(Number);
// Channels to re-encode even though they are already 16:9, e.g. analog channels whose DVR GOP
// cannot go below one second (--reencode 7,9).
// Also read from REENCODE in /etc/conf.d/dvr-motion, so a later run keeps the choice.
const REENCODE = new Set(opt('--reencode', process.env.REENCODE || '').split(',').filter(Boolean).map(Number));
const [FIRST, LAST] = opt('--channels', '1-14').split('-').map(Number);
const VLAN = opt('--vlan', '30');
const PREFIX = opt('--prefix', '192.168.30');
const CTID = opt('--ctid', '111');
const ONVIF_CONFIG = opt('--onvif-config', '/opt/onvif-server/config.yaml');
const GO2RTC_CONFIG = opt('--go2rtc-config', '/opt/go2rtc.yaml');
const MOTION_CONF = opt('--motion-conf', '/etc/conf.d/dvr-motion');

const { DVR_HOST, DVR_USER, DVR_PASS } = process.env;
const DVR_PORT = process.env.DVR_PORT || '80';
if (!DVR_HOST || !DVR_USER || !DVR_PASS) {
  console.error('Load the DVR settings first: . /etc/conf.d/dvr-motion');
  process.exit(2);
}

const yaml = require(path.join(path.dirname(ONVIF_CONFIG), 'node_modules', 'yaml'));

function cgi(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: DVR_HOST, port: DVR_PORT, path: p,
      headers: { Authorization: 'Basic ' + Buffer.from(`${DVR_USER}:${DVR_PASS}`).toString('base64') } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => res.statusCode === 200 ? resolve(body) : reject(new Error(`${p}: HTTP ${res.statusCode}`)));
    }).on('error', reject);
  });
}
const kv = (body) => Object.fromEntries(body.trim().split(/\r?\n/).map((l) => {
  const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
}));

// How each DVR resolution becomes a square-pixel 16:9 picture Protect shows correctly.
function plan(width, height) {
  if (width * 9 === height * 16) return { copy: true, width, height };         // already 16:9
  if (height >= 1080) return { copy: false, width: 1920, height: 1080, bitrate: '3M', maxrate: '4M', kbps: 3072 };
  return { copy: false, width: 1280, height: 720, bitrate: '1500k', maxrate: '2M', kbps: 1536 };
}

(async () => {
  const [titles, encode, type, serial, version] = await Promise.all([
    cgi('/cgi-bin/configManager.cgi?action=getConfig&name=ChannelTitle').then(kv),
    cgi('/cgi-bin/configManager.cgi?action=getConfig&name=Encode').then(kv),
    cgi('/cgi-bin/magicBox.cgi?action=getDeviceType').then(kv),
    cgi('/cgi-bin/magicBox.cgi?action=getSerialNo').then(kv),
    cgi('/cgi-bin/magicBox.cgi?action=getSoftwareVersion').then(kv),
  ]);
  const firmware = (version.version || '').split(',')[0];

  const current = fs.existsSync(ONVIF_CONFIG) ? yaml.parse(fs.readFileSync(ONVIF_CONFIG, 'utf8')) : {};
  const byName = Object.fromEntries((current.onvif || []).map((c) => [c.name, c]));
  const rtspUrl = (ch, sub = 0) => `rtsp://${DVR_USER}:${DVR_PASS}@${DVR_HOST}:554/cam/realmonitor?channel=${ch}&subtype=${sub}`;

  const streams = [], cameras = [], motion = [], pct = [], report = [], dvrFixes = [];
  for (let ch = FIRST; ch <= LAST; ch++) {
    const i = ch - 1, nn = String(ch).padStart(2, '0');
    const v = (k, f = 'MainFormat[0]') => encode[`table.Encode[${i}].${f}.Video.${k}`];
    // Motion and alarm profiles: the DVR switches the main stream to them on events.
    for (const f of [1, 2]) {
      const e = (k) => v(k, `MainFormat[${f}]`);
      if (e('Compression') !== 'H.264' || e('Profile') !== v('Profile'))
        dvrFixes.push([`Encode[${i}].MainFormat[${f}].Video.Compression=H.264`, `Encode[${i}].MainFormat[${f}].Video.Profile=${v('Profile')}`]);
      if (e('FPS') !== v('FPS') || e('GOP') !== v('GOP') || e('BitRate') !== v('BitRate'))
        dvrFixes.push(['FPS', 'GOP', 'BitRate'].map((k) => `Encode[${i}].MainFormat[${f}].Video.${k}=${v(k)}`));
    }
    const title = titles[`table.ChannelTitle[${i}].Name`] || `Canal ${nn}`;
    const w = Number(v('Width')), h = Number(v('Height')), fps = Number(v('FPS')) || 15;
    if (v('Compression') !== 'H.264') report.push(`!! channel ${ch} is ${v('Compression')}, switch it to H.264 on the DVR`);
    let p = plan(w, h);
    if (p.copy && REENCODE.has(ch))
      p = h >= 1080 ? { copy: false, width: 1920, height: 1080, bitrate: '3M', maxrate: '4M', kbps: 3072 }
                    : { copy: false, width: 1280, height: 720, bitrate: '1500k', maxrate: '2M', kbps: 1536 };
    const name = `Camera${nn}`;
    const old = byName[name];

    if (p.copy) {
      streams.push(`  cam${ch}: "${rtspUrl(ch)}"`);
      if (Number(v('GOP')) !== gop(fps)) dvrFixes.push([`Encode[${i}].MainFormat[0].Video.GOP=${gop(fps)}`]);
    } else {
      streams.push(`  cam${ch}: "ffmpeg:${rtspUrl(ch)}#video=h264#width=${p.width}#height=${p.height}#hardware=vaapi` +
        `#raw=-rc_mode CQP -qp ${QP_HQ}"`);
    }
    const subFps = Number(v('FPS', 'ExtraFormat[0]')) || 7;
    if (!SINGLE) {
      streams.push(`  cam${ch}_sub: "ffmpeg:${rtspUrl(ch, 1)}#video=h264#width=${LQ_W}#height=${LQ_H}#hardware=vaapi` +
        `#raw=-rc_mode CQP -qp ${QP_LQ}"`);
      const x = (k) => v(k, 'ExtraFormat[0]');
      if (x('Compression') !== 'H.264') dvrFixes.push([`Encode[${i}].ExtraFormat[0].Video.Compression=H.264`]);
      if (Number(x('BitRate')) < 512 || Number(x('GOP')) !== subFps)
        dvrFixes.push([`Encode[${i}].ExtraFormat[0].Video.BitRate=512`, `Encode[${i}].ExtraFormat[0].Video.GOP=${subFps}`]);
    }

    const mac = old ? old.mac : `aa:bb:cc:00:30:${nn}`;
    const cam = {
      mac,
      ports: old ? old.ports : { server: 8081, rtsp: 8600 + ch, snapshot: 8700 + ch },
      name,
      singleStream: SINGLE,
      uuid: old ? old.uuid : crypto.randomUUID(),
      device: {
        manufacturer: 'Intelbras',
        // The DVR's model, so Protect's model filter shows one entry for all channels. Protect names
        // a new camera "<manufacturer> <model>": rename each camera in Protect after adopting it.
        model: type.type,
        firmwareVersion: firmware,
        serialNumber: `${serial.sn}-CH${nn}`,
        hardwareId: `Canal ${nn} - ${title}`,
      },
      highQuality: {
        rtsp: `/cam${ch}`,
        snapshot: `/api/frame.jpeg?src=cam${ch}`,
        width: p.width,
        height: p.height,
        framerate: fps,
        bitrate: p.copy ? Number(v('BitRate')) : p.kbps,
        quality: 4,
        h264Profile: 'High',
        govLength: gop(fps),
      },
      ...(SINGLE ? {} : { lowQuality: {
        rtsp: `/cam${ch}_sub`,
        snapshot: `/api/frame.jpeg?src=cam${ch}_sub`,
        width: LQ_W,
        height: LQ_H,
        framerate: subFps,
        bitrate: 400,
        quality: 1,
        h264Profile: 'High',
        govLength: gop(subFps),
      } }),
      target: { hostname: '127.0.0.1', ports: { rtsp: 8556, snapshot: 1984 } },
    };
    cameras.push(cam);
    motion.push(`${ch}:${name}`);
    report.push(`${name}  ${String(w + 'x' + h).padEnd(9)} -> ${p.width}x${p.height} ${p.copy ? 'copy     ' : 're-encode'}` +
      `${SINGLE ? '' : ` + ${LQ_W}x${LQ_H}`}  ${cam.device.hardwareId}` +
      (old ? '  (kept MAC/UUID)' : `  eth${i} ${mac} ${PREFIX}.2${nn}`));
    if (!old)
      pct.push(`pct set ${CTID} -net${i} name=eth${i},bridge=vmbr0,hwaddr=${mac.toUpperCase()},ip=${PREFIX}.2${nn}/24,type=veth,tag=${VLAN}`);
  }

  const go2rtc = [
    // Only onvif-server (127.0.0.1) talks to go2rtc. Its API would otherwise hand anyone on the
    // network the config, DVR passwords included.
    'api:', '  listen: "127.0.0.1:1984"',
    'rtsp:', '  listen: "127.0.0.1:8556"',
    'webrtc:', '  listen: ""',
    'ffmpeg:',
    `  # a keyframe every ${KEYFRAME} s whatever the frame rate, so Protect can seek precisely`,
    `  h264/vaapi: "-c:v h264_vaapi -g 60 -force_key_frames expr:gte(t,n_forced*${KEYFRAME}) -bf 0 -profile:v high -level:v 4.1 -sei:v 0"`,
    'streams:', ...streams, '',
  ].join('\n');
  const onvif = yaml.stringify({ ...current, onvif: cameras });
  const cameraLine = `export CAMERAS="${motion.join(' ')}"`;

  console.log(report.join('\n'));
  if (dvrFixes.length)
    console.log(`\nDVR changes (${dvrFixes.length} calls):\n${dvrFixes.map((f) => '  ' + f.join('&')).join('\n')}`);
  if (pct.length) console.log(`\nOn the Proxmox host, then reboot the container:\n${pct.join('\n')}\npct reboot ${CTID}`);

  if (!WRITE) {
    console.log('\nDry run: nothing written. Add --write to apply.');
    return;
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  for (const f of [GO2RTC_CONFIG, ONVIF_CONFIG, MOTION_CONF]) if (fs.existsSync(f)) fs.copyFileSync(f, `${f}.bak-${stamp}`);
  fs.writeFileSync(GO2RTC_CONFIG, go2rtc, { mode: 0o600 });
  fs.writeFileSync(ONVIF_CONFIG, onvif);
  const conf = fs.readFileSync(MOTION_CONF, 'utf8').replace(/^export CAMERAS=.*$/m, cameraLine);
  fs.writeFileSync(MOTION_CONF, conf, { mode: 0o600 });
  // The DVR rejects long requests, so a few settings per call.
  for (const f of dvrFixes) {
    const r = (await cgi(`/cgi-bin/configManager.cgi?action=setConfig&${f.join('&')}`)).trim();
    if (r !== 'OK') console.log(`DVR did not accept ${f.join('&')}: ${r}`);
  }
  if (dvrFixes.length) console.log(`DVR: ${dvrFixes.length} changes sent.`);
  console.log(`\nWritten (backups *.bak-${stamp}). Restart go2rtc, onvif-server and dvr-motion.`);
})().catch((e) => { console.error(e.message); process.exit(1); });
