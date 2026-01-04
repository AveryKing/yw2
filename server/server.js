const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');

// --- Configuration ---
const SFS_PORT = 9339; // The client expects this for Socket
const HTTP_PORT = 8080;

// --- Helper Functions ---

// Generate Sec-WebSocket-Accept hash
function generateAcceptValue(acceptKey) {
    return crypto
        .createHash('sha1')
        .update(acceptKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11', 'binary')
        .digest('base64');
}

// Simple WebSocket Frame Encoder (Text only)
function encodeWebSocketFrame(data) {
    const payload = Buffer.from(data);
    const length = payload.length;
    const frames = [];

    // First byte: FIN=1, Opcode=1 (Text)
    const firstByte = 0x81;
    frames.push(Buffer.from([firstByte]));

    // Second byte: Mask=0, Payload Length
    if (length <= 125) {
        frames.push(Buffer.from([length]));
    } else if (length <= 65535) {
        const buf = Buffer.alloc(3);
        buf[0] = 126;
        buf.writeUInt16BE(length, 1);
        frames.push(buf);
    } else {
        const buf = Buffer.alloc(9);
        buf[0] = 127;
        buf.writeBigUInt64BE(BigInt(length), 1);
        frames.push(buf);
    }

    frames.push(payload);
    return Buffer.concat(frames);
}

// Decode WebSocket Frame
function decodeWebSocketFrame(buffer) {
    if (buffer.length < 2) return null;

    const firstByte = buffer[0];
    const secondByte = buffer[1];

    const fin = (firstByte & 0x80) === 0x80;
    const opcode = firstByte & 0x0F;
    const masked = (secondByte & 0x80) === 0x80;
    let payloadLen = secondByte & 0x7F;
    let offset = 2;

    if (payloadLen === 126) {
        if (buffer.length < 4) return null;
        payloadLen = buffer.readUInt16BE(2);
        offset += 2;
    } else if (payloadLen === 127) {
        if (buffer.length < 10) return null;
        payloadLen = buffer.readUInt32BE(6);
        offset += 8;
    }

    let maskingKey = null;
    if (masked) {
        if (buffer.length < offset + 4) return null;
        maskingKey = buffer.slice(offset, offset + 4);
        offset += 4;
    }

    if (buffer.length < offset + payloadLen) return null;

    let payload = buffer.slice(offset, offset + payloadLen);

    if (masked) {
        const unmasked = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ maskingKey[i % 4];
        }
        payload = unmasked;
    }

    return {
        fin,
        opcode,
        payload,
        bytesConsumed: offset + payloadLen
    };
}

// --- SmartFoxServer Logic ---

function handleSFSMessage(socket, msg) {
    console.log(`[SFS] Processing: ${msg}`);

    // 1. Handshake <ver v='...' />
    if (msg.includes("ver") && msg.includes("v=")) {
        sendSFS(socket, "<msg t='sys'><body action='apiOK' r='0'></body></msg>");
    }
    // 2. Login
    else if (msg.includes("login")) {
        const uid = 1;
        const user = "Guest";

        // LogOK
        sendSFS(socket, `<msg t='sys'><body action='logOK' r='0'><login id='${uid}' mod='1' n='${user}' /></body></msg>`);

        // Room List
        const roomList = `<rmList>
            <rm id='1' n='Lobby' maxu='50' maxs='50' temp='0' game='0' priv='0' lmb='0' ucnt='0' scnt='0' />
        </rmList>`;
        sendSFS(socket, `<msg t='sys'><body action='rmList' r='0'>${roomList}</body></msg>`);
    }
    // 3. Join Room
    else if (msg.includes("joinRoom")) {
        const roomId = 1;

        // JoinOK
        const uList = `<uLs>
            <u i='1' n='Guest' m='1' s='0' p='1'><vars /></u>
        </uLs>`;

        sendSFS(socket, `<msg t='sys'><body action='joinOK' r='${roomId}'><pid id='1' /><vars />${uList}</body></msg>`);

        // UserEnterRoom
        sendSFS(socket, `<msg t='sys'><body action='uER' r='${roomId}'><u i='1' n='Guest' m='1' s='0' p='1'><vars /></u></body></msg>`);
    }
    // 4. XML Extension Requests (xt)
    else if (msg.includes("<body action='xtReq'")) {
        const match = msg.match(/<!\[CDATA\[(.*?)\]\]>/);
        if (match) {
            try {
                const jsonObj = JSON.parse(match[1]);
                handleExtensionCommand(socket, jsonObj);
            } catch (e) {
                console.error("JSON Parse Error (XML wrapped)", e);
            }
        }
    }
    // 5. Raw JSON Requests
    else if (msg.trim().startsWith('{')) {
        try {
            const jsonObj = JSON.parse(msg);
            if (jsonObj.t === 'xt') {
                handleExtensionCommand(socket, jsonObj);
            }
        } catch (e) {
            console.error("JSON Parse Error (Raw)", e);
        }
    }
}

function handleExtensionCommand(socket, json) {
    // Structure: { b: { r: { c: 'cmd', ... } } } or { b: { x: 'ext', c: 'cmd' ... } }

    // Check various possible structures
    let cmd = null;
    let params = null;

    if (json.b) {
        if (json.b.r) { // Standard SFS
            cmd = json.b.r.c || json.b.r._cmd;
            params = json.b.r;
        } else {
            cmd = json.b.c || json.b._cmd;
            params = json.b;
        }
    }

    console.log(`[SFS] Extension Cmd: ${cmd}`);

    // Mock Responses
    if (cmd === 'getProfanityList') {
        const resp = {
            t: 'xt',
            b: {
                r: {
                    _cmd: 'getProfanityList',
                    list: []
                },
                x: 'myExt'
            }
        };
        sendExtensionResponse(socket, resp);
    } else if (cmd === 'myLife.getDailyBonus') {
         // Example response
         const resp = {
            t: 'xt',
            b: {
                r: {
                    _cmd: 'dailyBonus',
                    bonus: 100
                },
                x: 'myExt'
            }
         };
         sendExtensionResponse(socket, resp);
    }
}

function sendSFS(socket, xmlMsg) {
    // Client shim expects null byte delimiter
    const msgWithNull = xmlMsg + '\u0000';
    const frame = encodeWebSocketFrame(msgWithNull);
    socket.write(frame);
    console.log(`[SFS] Sent: ${xmlMsg}`);
}

function sendExtensionResponse(socket, jsonObj) {
    // Some clients expect raw JSON response if they sent raw JSON
    // But YoVilleApp.js `jsonReceived` handles { t: 'xt', ... }

    const jsonStr = JSON.stringify(jsonObj);

    // We can send raw JSON string + null byte
    const msgWithNull = jsonStr + '\u0000';
    const frame = encodeWebSocketFrame(msgWithNull);
    socket.write(frame);
    console.log(`[SFS] Sent JSON: ${jsonStr}`);
}


// --- HTTP & WebSocket Server ---

const server = http.createServer((req, res) => {
    const parsedUrl = url.parse(req.url, true);
    const pathname = parsedUrl.pathname;

    console.log(`[HTTP] ${req.method} ${req.url}`);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(200);
        res.end();
        return;
    }

    // Static Files
    if (pathname === '/' || pathname === '/index.html') {
        fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
            if (err) { res.writeHead(500); res.end('Error'); }
            else { res.writeHead(200, {'Content-Type': 'text/html'}); res.end(data); }
        });
        return;
    }
    if (pathname === '/YoVilleApp.js') {
        fs.readFile(path.join(__dirname, '../YoVilleApp.js'), (err, data) => {
            if (err) { res.writeHead(500); res.end('Error'); }
            else { res.writeHead(200, {'Content-Type': 'application/javascript'}); res.end(data); }
        });
        return;
    }
    if (pathname === '/config.xml') {
        fs.readFile(path.join(__dirname, 'config.xml'), (err, data) => {
            if (err) { res.writeHead(500); res.end('Error'); }
            else { res.writeHead(200, {'Content-Type': 'text/xml'}); res.end(data); }
        });
        return;
    }

    // Mock API
    if (pathname.includes('.php')) {
        res.writeHead(200, {'Content-Type': 'text/plain'}); // Or application/xml depending on endpoint

        if (pathname.includes('player_info.php')) {
            // Usually returns XML or UrlEncoded. YoVille often uses XML.
            // Mocking a basic player XML
            const playerXml = `<player>
                <id>1</id>
                <name>Guest</name>
                <coins>1000</coins>
                <cash>100</cash>
                <level>1</level>
                <xp>0</xp>
                <energy>10</energy>
                <maxEnergy>10</maxEnergy>
            </player>`;
            // Or if it expects vars:
            // res.end("result=ok&isNewUser=0&id=1&name=Guest");

            // Let's guess simple OK for now or look deeper if it fails.
            res.end("result=ok&isNewUser=0&id=1");
        } else if (pathname.includes('get_top_rooms.php')) {
            res.end("<rooms></rooms>");
        } else if (pathname.includes('endpoints.php')) {
             res.end(JSON.stringify({result: "ok"}));
        } else {
            res.end("ok=1");
        }
        return;
    }

    // BlueBox
    if (pathname.includes('BlueBox')) {
        res.writeHead(200);
        res.end("ok");
        return;
    }

    res.writeHead(404);
    res.end('Not Found');
});

// WebSocket Upgrade
const handleUpgrade = (req, socket, head) => {
    console.log('[WS] Upgrade request');
    const acceptKey = req.headers['sec-websocket-key'];
    const hash = generateAcceptValue(acceptKey);
    const responseHeaders = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${hash}`
    ];
    socket.write(responseHeaders.join('\r\n') + '\r\n\r\n');
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (true) {
            const frame = decodeWebSocketFrame(buffer);
            if (!frame) break;
            buffer = buffer.slice(frame.bytesConsumed);
            if (frame.opcode === 0x8) {
                socket.end(); return;
            }
            if (frame.opcode === 0x1) {
                const msg = frame.payload.toString();
                const cleanMsg = msg.replace(/\u0000/g, '');
                handleSFSMessage(socket, cleanMsg);
            }
        }
    });
    socket.on('error', (err) => console.error('[WS] Error:', err.message));
};

server.on('upgrade', handleUpgrade);

server.listen(HTTP_PORT, () => {
    console.log(`[HTTP/WS] Server listening on port ${HTTP_PORT}`);
});

// SFS Port (9339) also needs WS support if client connects there via WS
const sfsWsServer = http.createServer();
sfsWsServer.on('upgrade', handleUpgrade);
sfsWsServer.listen(SFS_PORT, () => {
    console.log(`[SFS-WS] Server listening on port ${SFS_PORT}`);
});

// Flash Policy (Raw TCP on 843)
const policyServer = require('net').createServer((socket) => {
    socket.once('data', (data) => {
        if (data.toString().includes('<policy-file-request/>')) {
            socket.write('<cross-domain-policy><allow-access-from domain="*" to-ports="*" /></cross-domain-policy>\0');
            socket.end();
        }
    });
});
policyServer.on('error', (err) => { console.log("[Policy] 843 error (permission?)"); });
try { policyServer.listen(843); } catch(e) {}
