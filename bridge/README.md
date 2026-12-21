# Bridge: a Dahua/Intelbras DVR in UniFi Protect, with motion

This folder holds what it takes to put every channel of a Dahua-style DVR (tested with an
Intelbras MHDX 1116) into UniFi Protect as ONVIF third-party cameras, with the DVR's own motion
detection showing up as motion events in Protect.

```
DVR --RTSP--> go2rtc (H.264, 1920x1080, VAAPI) --> onvif-server --ONVIF--> UniFi Protect
DVR --eventManager.cgi--> dvr-motion.js --POST /motion/<name>--> onvif-server --PullPoint--> Protect
```

- **go2rtc** reads each DVR channel and re-encodes it when needed (Protect shows no H.265 and
  ignores the 2:1 pixel aspect of 1080P-Lite, so those channels are scaled to 1920x1080).
- **onvif-server** (this repository) presents each channel as a virtual ONVIF camera with its own
  MAC and IP. The Events service (PullPoint) and the motion API come from the commit that adds them.
- **dvr-motion.js** subscribes to the DVR's event stream and sets motion on the matching virtual
  camera. It needs only Node.js.

Protect needs version 7.1 or later for motion from third-party cameras, and it only reads a
camera's services when it adopts it: re-adopt a camera after turning events on.

## Files

| File | Installed as |
|---|---|
| `dvr-motion.js` | run in place from `/opt/onvif-server/bridge/` |
| `dvr-motion.conf.example` | `/etc/conf.d/dvr-motion` (chmod 600, holds the DVR password) |
| `config.example.yaml` | `/opt/onvif-server/config.yaml` |
| `go2rtc.example.yaml` | `/opt/go2rtc.yaml` (chmod 600) |
| `openrc/go2rtc`, `openrc/onvif-server`, `openrc/dvr-motion`, `openrc/camera-routes` | `/etc/init.d/` (Alpine, OpenRC) |
| `logrotate.conf` | `/etc/logrotate.d/camera-bridge` (`apk add logrotate`) |
| `gen-config.js` | run in place: writes the go2rtc, onvif-server and dvr-motion configs for every DVR channel |

## Install (Alpine LXC)

```sh
apk add nodejs npm git ffmpeg intel-media-driver
git clone https://github.com/frieck/onvif-server.git /opt/onvif-server
cd /opt/onvif-server && npm install
# go2rtc: put the binary in /usr/local/bin and its config in /opt/go2rtc.yaml

cp bridge/config.example.yaml /opt/onvif-server/config.yaml
(umask 077; head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > /opt/onvif-server/motion.token)
(umask 077; cp bridge/dvr-motion.conf.example /etc/conf.d/dvr-motion)
cp bridge/openrc/* /etc/init.d/ && chmod 755 /etc/init.d/go2rtc /etc/init.d/onvif-server /etc/init.d/dvr-motion /etc/init.d/camera-routes
# edit /etc/conf.d/dvr-motion, run gen-config.js (below), then
for s in camera-routes go2rtc onvif-server dvr-motion; do rc-update add $s default; rc-service $s start; done
```

To update later: `cd /opt/onvif-server && git pull && rc-service onvif-server restart && rc-service dvr-motion restart`.

Logs go to `/var/log/go2rtc.log`, `/var/log/onvif-server.log` and `/var/log/dvr-motion.log`.

## Checking it

```sh
# raise and clear motion by hand
T=$(cat /opt/onvif-server/motion.token)
curl -X POST -H "Authorization: Bearer $T" "http://127.0.0.1:8099/motion/Camera01?state=on"
curl -X POST -H "Authorization: Bearer $T" "http://127.0.0.1:8099/motion/Camera01?state=off"
# the DVR's own events, as dvr-motion sees them
tail -f /var/log/dvr-motion.log
```

## One IP per camera

Protect tells cameras apart by address: two virtual cameras on one IP (different ports) become one
camera in Protect, the second adoption replacing the first. So every camera gets its own network
interface, MAC and IP. On a Proxmox LXC that is one `netN` per camera, all on the same VLAN:

- camera 1 uses `eth0`; camera N uses `eth<N-1>` with MAC `aa:bb:cc:00:30:NN` and IP `<prefix>.2NN`
  (static, so keep `.200`-`.254` out of the DHCP range);
- `openrc/camera-routes` makes each address answer ARP and send traffic only through its own
  interface (source routing, `arp_ignore`/`arp_announce`); without it the NVR sees addresses jump
  between MACs;
- the ONVIF port can be 8081 everywhere, but each camera needs its own RTSP and snapshot ports,
  because those listen on every address.

`gen-config.js` reads channel names and resolutions from the DVR and writes all of it, keeping the
MAC, UUID and ports of cameras that already exist so Protect keeps them adopted. It prints the
`pct set` commands for the new interfaces. Like a UniFi camera, each camera offers two streams:

- high quality, from the DVR's main stream: channels that are not square-pixel 16:9 (1080N
  960x1080, 960H 960x480) are re-encoded on the GPU to 1920x1080 or 1280x720 with a VBR cap; 16:9
  channels are passed through untouched;
- low quality, 960x540 from the DVR's sub stream (D1, also not square-pixel), re-encoded on the GPU
  (`--lq`, `--qp-lq`, default 28). Protect shows this stream in multi-view, on phones in auto
  quality and in LQ playback, so 640x360 looked visibly worse there. Protect's timeline scrubbing
  thumbnails do not come from it: Protect makes them from the high quality stream at a small fixed
  size, and for third-party cameras they stay blurry whatever the streams are.

It also sets the DVR up so the streams never change under Protect: the motion and alarm encode
profiles match the normal one (these DVRs switch the main stream to them on every event, and they
default to H.265 at 30 fps), a one-second keyframe interval on copied streams, and the sub stream at
512 kb/s. The DVR rejects long requests, so it sends a few settings per call. `--single-stream`
offers the high quality stream twice instead of making a low quality one.

Resources measured with 14 channels (12 re-encoded high quality streams) on an i7-10700's UHD 630:
the GPU's video engine ~45% busy and its render engine ~38%; the container needed 4 cores (one core
starved ffmpeg and the cameras dropped) and ~1.3 GB of RAM for the high quality streams alone, each
VAAPI ffmpeg taking about 100 MB.

```sh
. /etc/conf.d/dvr-motion && node /opt/onvif-server/bridge/gen-config.js            # dry run
. /etc/conf.d/dvr-motion && node /opt/onvif-server/bridge/gen-config.js --write    # apply
```

Re-encoding is needed for those channels: the DVR's streams carry no pixel aspect ratio, and
UniFi Protect ignores one even when it is there. Passing channel 1 through with
`-c:v copy -bsf:v h264_metadata=sample_aspect_ratio=2/1` (960x1080 declared as 16:9) still showed a
squashed picture in Protect.

## Keyframes and scrubbing

Protect can only start playback on a keyframe, so long keyframe intervals make scrubbing jump and
stall, backwards above all. `gen-config.js --keyframe 0.5` (the default) makes the GPU encoder
emit a keyframe every half second whatever the frame rate, and sets the DVR's GOP to half a second
on passed-through channels. Some analog channels refuse a GOP below one second of frames; re-encode
those too with `--reencode <channels>` (e.g. `--reencode 7`).

## Keeping the DVR's traffic off the router

If the DVR sits on another VLAN, every stream the host pulls from it is routed through the gateway.
On a UniFi console that put ~27 Mb/s through its DPI engine (`dpi-flow` at 64% CPU) and the console
ran out of CPU and memory: Protect stopped making timeline thumbnails. Give the host a leg on the
DVR's VLAN instead (`eth14` here), with no default route and no DNS from it (dhcpcd: `interface eth14`,
`nogateway`, `nooption domain_name_servers, domain_name, domain_search`), so the streams stay on
the switch. Then firewall that leg, since it sits on a network you may not control:

```sh
apk add iptables ip6tables
for t in iptables ip6tables; do
  $t -N VLAN10_IN; $t -A VLAN10_IN -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  [ $t = iptables ] && $t -A VLAN10_IN -s <dvr-ip> -j ACCEPT && $t -A VLAN10_IN -p udp --dport 68 -j ACCEPT
  $t -A VLAN10_IN -j DROP; $t -I INPUT -i eth14 -j VLAN10_IN
done
rc-service iptables save; rc-service ip6tables save; rc-update add iptables; rc-update add ip6tables
```

Accept the DVR's address outright: conntrack marks some TCP retransmissions invalid, and dropping
them stalls the streams.

## What Protect is told about each camera

Protect reads these only when it adopts a camera, so re-adopt after changing them:

- `device`: manufacturer, model, firmware, serial and hardware id. Protect names a new camera
  "manufacturer model" and lists cameras by model, so `gen-config.js` reports the DVR's model for
  every channel (one entry in Protect's model filter) and the channel in the serial number and
  hardware id; rename each camera in Protect after adopting it. Without `device` every camera shows
  as "Onvif Cardinal".
- `h264Profile` and `govLength` per stream: report what the stream really is (go2rtc's VAAPI
  encoder makes High profile; set its GOP to one second with the `ffmpeg:` override in
  `go2rtc.example.yaml`, because Protect can only start playback on a keyframe and a long GOP makes
  scrubbing jump; the DVR's own streams use the GOP set on the DVR).
- `singleStream` (top level for every camera, or per camera): offer the high quality stream as the
  low quality one too. Protect uses LQ for multi-view, phones and LQ playback, and HQ for full
  screen; when the two differ in shape or framing the picture jumps as it switches. One stream means
  one picture and one encode per camera, but multi-view pulls the full stream.
- Discovery no longer advertises PTZ unless the camera sets `ptz: true`.

## Notes on the DVR

- The CGI API uses Basic authentication. With curl, pass `-g` because of the brackets in
  `codes=[VideoMotion]`.
- Each event carries `index`, the channel minus one. `CAMERAS="1:Camera01 2:Camera02"` maps
  channels to the `name` of each camera in the onvif-server config.
- Switch every channel to H.264 on the DVR (Protect shows a black picture for H.265).

## Credits

- onvif-server © 2024 Daniela Hasenbring, MIT licence.
- The Events service and motion API come from
  [leeshellard/onvif-motion-bridge](https://github.com/leeshellard/onvif-motion-bridge), MIT licence
  (see `NOTICE-motion-events`).
- [go2rtc](https://github.com/AlexxIT/go2rtc) by Alexey Khit, MIT licence.
