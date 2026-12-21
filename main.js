const tcpProxy = require('node-tcp-proxy');
const onvifServer = require('./src/onvif-server');
const configBuilder = require('./src/config-builder');
const package = require('./package.json');
const argparse = require('argparse');
const readline = require('readline');
const stream = require('stream');
const yaml = require('yaml');
const fs = require('fs');
const simpleLogger = require('simple-node-logger-se');

const parser = new argparse.ArgumentParser({
    description: 'Virtual Onvif Server'
});

parser.add_argument('-v', '--version', { action: 'store_true', help: 'show the version information' });
parser.add_argument('-cc', '--create-config', { action: 'store_true', help: 'create a new config' });
parser.add_argument('-d', '--debug', { action: 'store_true', help: 'show onvif requests' });
parser.add_argument('config', { help: 'config filename to use', nargs: '?'});

let args = parser.parse_args();

if (args) {
    const logger = simpleLogger.createSimpleLogger();
    if (args.debug)
        logger.setLevel('trace');

    if (args.version) {
        logger.info('Version: ' + package.version);
        return;
    }

    if (args.create_config) {
        let mutableStdout = new stream.Writable({
            write: function(chunk, encoding, callback) {
                if (!this.muted || chunk.toString().includes('\n'))
                    process.stdout.write(chunk, encoding);
                callback();
            }
        });

        const rl = readline.createInterface({
            input: process.stdin,
            output: mutableStdout,
            terminal: true
        });

        mutableStdout.muted = false;
        rl.question('Onvif Server: ', (hostname) => {
            rl.question('Onvif Username: ', (username) => {
                mutableStdout.muted = true;
                process.stdout.write('Onvif Password: ');
                rl.question('', (password) => {
                    console.log('Generating config ...');
                    configBuilder.createConfig(hostname, username, password).then((config) => {
                        if (config) {
                            console.log('# ==================== CONFIG START ====================');
                            console.log(yaml.stringify(config));
                            console.log('# ===================== CONFIG END =====================');
                        } else
                        console.log('Failed to create config!');
                    });
                    rl.close();
                });
            });
        });

    } else if (args.config) {
        let configData;
        try {
            configData = fs.readFileSync(args.config, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') {
                logger.error('File not found: ' + args.config);
                return -1;
            }
            throw error;
        }

        let config;
        try {
            config = yaml.parse(configData);
        } catch (error) {
            logger.error('Failed to read config, invalid yaml syntax.')
            return -1;
        }

        let proxies = {};
        let snapshotProxies = []; // HTTP proxies that pass only each camera's own snapshot paths
        let servers = {}; // MOTION PATCH: by name, for the motion API

        for (let onvifConfig of config.onvif) {
            // `singleStream` at the top of the config is the default for every camera
            if (onvifConfig.singleStream === undefined && config.singleStream !== undefined)
                onvifConfig.singleStream = config.singleStream;
            let server = onvifServer.createServer(onvifConfig, logger);
            servers[onvifConfig.name] = server;
            if (server.getHostname()) {
                logger.info(`Starting virtual onvif server for ${onvifConfig.name} on ${server.getHostname()}:${onvifConfig.ports.server} ...`);
                server.startServer();
                server.startDiscovery();
                if (args.debug)
                    server.enableDebugOutput();
                logger.info('  Started!');
                logger.info('');

                // RTSP proxy bound to the camera's own address, so the stream is reachable only through
                // the virtual camera and not on every network the host is on.
                if (onvifConfig.ports.rtsp && onvifConfig.target.ports.rtsp) {
                    const key = `${server.getHostname()}:${onvifConfig.ports.rtsp}`;
                    proxies[key] = { listen: server.getHostname(), port: onvifConfig.ports.rtsp, host: onvifConfig.target.hostname, targetPort: onvifConfig.target.ports.rtsp };
                }
                // Snapshots go through an HTTP proxy that passes only this camera's snapshot paths: a raw
                // TCP proxy would expose everything else the target serves (go2rtc's API, its config).
                if (onvifConfig.ports.snapshot && onvifConfig.target.ports.snapshot)
                    snapshotProxies.push({
                        name: onvifConfig.name,
                        host: server.getHostname(),
                        port: onvifConfig.ports.snapshot,
                        target: onvifConfig.target,
                        paths: new Set([onvifConfig.highQuality.snapshot, onvifConfig.lowQuality && onvifConfig.lowQuality.snapshot].filter(Boolean))
                    });
            } else {
                logger.error(`Failed to find IP address for MAC address ${onvifConfig.mac}`)
                return -1;
            }
        }
        
        for (const p of Object.values(proxies)) {
            logger.info(`Starting tcp proxy from ${p.listen}:${p.port} to ${p.host}:${p.targetPort} ...`);
            tcpProxy.createProxy(p.port, p.host, p.targetPort, { hostname: p.listen });
            logger.info('  Started!');
            logger.info('');
        }

        for (const sp of snapshotProxies) {
            require('http').createServer((req, res) => {
                if (req.method !== 'GET' || !sp.paths.has(req.url)) {
                    res.writeHead(404, { 'Content-Type': 'text/plain' });
                    return res.end('not found\n');
                }
                const upstream = require('http').get({ host: sp.target.hostname, port: sp.target.ports.snapshot, path: req.url, timeout: 15000 }, (r) => {
                    res.writeHead(r.statusCode, { 'Content-Type': r.headers['content-type'] || 'image/jpeg' });
                    r.pipe(res);
                });
                upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
                upstream.on('error', (e) => {
                    logger.warn(`${sp.name}: snapshot ${req.url} failed: ${e.message}`);
                    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
                    res.end();
                });
            }).listen(sp.port, sp.host);
            logger.info(`Snapshot proxy for ${sp.name} on ${sp.host}:${sp.port} (${[...sp.paths].join(', ')})`);
        }

        // MOTION PATCH: motion trigger API, e.g. POST /motion/EufyCam?state=on with "Authorization: Bearer <token>"
        if (config.motionApi) {
            const token = fs.readFileSync(config.motionApi.tokenFile, 'utf8').trim();
            const maxMotion = (config.motionApi.maxMotionSeconds || 120) * 1000;
            require('http').createServer((req, res) => {
                const done = (code, msg) => { res.writeHead(code, { 'Content-Type': 'text/plain' }); res.end(msg + '\n'); };
                const u = new URL(req.url, 'http://localhost');
                const m = /^\/motion\/([^/]+)$/.exec(u.pathname);
                if (req.method !== 'POST' || !m) return done(404, 'not found');
                if (!token || req.headers['authorization'] !== 'Bearer ' + token) return done(401, 'unauthorized');
                const name = decodeURIComponent(m[1]);
                const server = servers[name];
                if (!server) return done(404, 'unknown camera');
                const state = u.searchParams.get('state');
                if (state !== 'on' && state !== 'off') return done(400, 'state must be on or off');
                const changed = server.setMotion(state === 'on');
                logger.info(`Motion ${state} for ${name}${changed ? '' : ' (unchanged)'}`);
                clearTimeout(server.motionTimer);
                if (state === 'on')
                    server.motionTimer = setTimeout(() => { if (server.setMotion(false)) logger.info(`Motion auto-cleared for ${name}`); }, maxMotion);
                done(200, 'ok');
            }).listen(config.motionApi.port, config.motionApi.host);
            logger.info(`Motion API listening on ${config.motionApi.host}:${config.motionApi.port}`);
        }

    } else {
        logger.error('Please specifiy a config filename!');
        return -1;
    }

    return 0;
}
