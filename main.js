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

                if (!proxies[onvifConfig.target.hostname])
                    proxies[onvifConfig.target.hostname] = {}
                
                if (onvifConfig.ports.rtsp && onvifConfig.target.ports.rtsp)
                    proxies[onvifConfig.target.hostname][onvifConfig.ports.rtsp] = onvifConfig.target.ports.rtsp;
                if (onvifConfig.ports.snapshot && onvifConfig.target.ports.snapshot)
                    proxies[onvifConfig.target.hostname][onvifConfig.ports.snapshot] = onvifConfig.target.ports.snapshot;
            } else {
                logger.error(`Failed to find IP address for MAC address ${onvifConfig.mac}`)
                return -1;
            }
        }
        
        for (let destinationAddress in proxies) {
            for (let sourcePort in proxies[destinationAddress]) {
                logger.info(`Starting tcp proxy from port ${sourcePort} to ${destinationAddress}:${proxies[destinationAddress][sourcePort]} ...`);
                tcpProxy.createProxy(sourcePort, destinationAddress, proxies[destinationAddress][sourcePort]);
                logger.info('  Started!');
                logger.info('');
            }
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
