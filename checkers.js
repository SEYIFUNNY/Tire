/**
 * checkers.js
 * Clean, deploy-ready WhatsApp Checker with no auto-QR, QR 60s expire, manual reconnect via /qr
 *
 * Dependencies:
 *   npm i @whiskeysockets/baileys telegraf qrcode node-fetch pino
 *
 * Usage:
 *   BOT_TOKEN and ADMIN_ID can be set as environment variables, otherwise edit below.
 *
 * Save as checkers.js and run: node checkers.js
 */

const fs = require('fs');
const path = require('path');
const { Telegraf } = require('telegraf');
const { makeWASocket, useMultiFileAuthState, delay } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode');
const fetch = require('node-fetch');

const BOT_TOKEN = process.env.BOT_TOKEN || '8533364569:AAEnzGUOJFnv-u2nGzPJ6Ge0U6E1EtZuH5w'; // replace or set env
const ADMIN_ID = Number(process.env.ADMIN_ID || 7958281142); // replace or set env (as number)
const CHECK_DELAY = 10000; // ms between checks (adjust as needed)
const MAX_NUMBERS = 500;

if (!BOT_TOKEN || !ADMIN_ID) {
    console.error('Please set BOT_TOKEN and ADMIN_ID environment variables before running.');
    process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);
let sock = null;
let isConnecting = false;
let isConnected = false;
let currentQR = null;
let connectionTimeout = null;
let manualQRRequested = false; // only generate/send QR when this true

const logger = pino({ level: 'silent' });

function authFolderExists() {
    return fs.existsSync('auth_info');
}

function deleteAuthFolder() {
    if (authFolderExists()) {
        try {
            fs.rmSync('auth_info', { recursive: true, force: true });
            console.log('Deleted auth_info folder');
        } catch (err) {
            console.log('Error deleting auth folder:', err);
        }
    }
}

async function connectWA() {
    // Only proceed if admin requested QR/manual connect
    if (!manualQRRequested) {
        console.log('connectWA called but manualQRRequested=false -> aborting connect.');
        return;
    }

    if (isConnecting) {
        console.log('Already connecting, skipping...');
        return;
    }

    isConnecting = true;
    isConnected = false;
    currentQR = null;

    console.log('=== Starting WhatsApp Connection (manual) ===');

    // clear any previous connection timeout
    if (connectionTimeout) {
        clearTimeout(connectionTimeout);
        connectionTimeout = null;
    }

    try {
        // Close existing socket if present
        if (sock) {
            try {
                console.log('Closing previous socket before new connect...');
                await sock.end();
            } catch (e) {
                // ignore
            }
            sock = null;
        }

        // Make sure auth folder exists (useMultiFileAuthState will create if not)
        const { state, saveCreds } = await useMultiFileAuthState('auth_info');

        sock = makeWASocket({
            auth: state,
            logger,
            browser: ['WhatsAppChecker', 'NodeJS', '1.0.0'],
            connectTimeoutMs: 45000,
            defaultQueryTimeoutMs: 30000,
            keepAliveIntervalMs: 20000,
            syncFullHistory: false,
            emitOwnEvents: true,
            fireInitQueries: true,
        });

        // save credentials on update
        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            try {
                const { connection, qr, lastDisconnect } = update;
                console.log('Connection update:', connection || 'undefined');

                // QR handling: ONLY when admin requested manual QR
                if (qr && !isConnected && manualQRRequested) {
                    console.log('QR Received (admin requested)');

                    // clear previous qr timeout if any
                    if (connectionTimeout) {
                        clearTimeout(connectionTimeout);
                    }

                    // set 60 seconds expiry
                    connectionTimeout = setTimeout(async () => {
                        if (!isConnected) {
                            console.log('QR expired (60s). Cleaning session and waiting for /qr.');
                            try {
                                await bot.telegram.sendMessage(
                                    ADMIN_ID,
                                    '⛔ *QR expired (60s).* Send /qr to generate a new one.'
                                );
                            } catch (e) {
                                console.log('Failed to notify admin about QR expiry:', e?.message || e);
                            }

                            // delete session & reset flags
                            try { await sock.end(); } catch {}
                            sock = null;
                            isConnecting = false;
                            manualQRRequested = false;
                            currentQR = null;
                        }
                    }, 60000);

                    // send QR image to admin
                    try {
                        const qrImage = await qrcode.toDataURL(qr);
                        await bot.telegram.sendPhoto(
                            ADMIN_ID,
                            { source: Buffer.from(qrImage.split(',')[1], 'base64') },
                            { caption: '🔑 Scan this QR within *60 seconds*\nWhatsApp → Settings → Linked Devices → Link a Device' }
                        );

                        // also print terminal QR
                        const terminalQR = await qrcode.toString(qr, { type: 'terminal', small: true });
                        console.log('\n=== SCAN THIS QR IN WHATSAPP ===');
                        console.log(terminalQR);
                        console.log('================================\n');

                        currentQR = qr;
                    } catch (err) {
                        console.log('Error sending QR to admin:', err);
                    }
                }

                // Connection opened
                if (connection === 'open') {
                    console.log('✅ CONNECTED TO WHATSAPP');
                    isConnected = true;
                    isConnecting = false;

                    // clear QR timeout
                    if (connectionTimeout) {
                        clearTimeout(connectionTimeout);
                        connectionTimeout = null;
                    }

                    currentQR = null;
                    manualQRRequested = false;

                    // Notify admin
                    try {
                        const userInfo = sock?.user?.id ? `Connected as: ${sock.user.id.split(':')[0]}` : 'Connected';
                        await bot.telegram.sendMessage(ADMIN_ID, `✅ ${userInfo}\n\nSend /check to start checking numbers`);
                    } catch (err) {
                        console.log('Failed to send connected message to admin:', err);
                    }
                }

                // Connection closed
                if (connection === 'close') {
                    console.log('🔴 Connection closed');

                    // clear qr timeout if any
                    if (connectionTimeout) {
                        clearTimeout(connectionTimeout);
                        connectionTimeout = null;
                    }

                    const statusCode = lastDisconnect?.error?.output?.statusCode;
                    const error = lastDisconnect?.error;
                    const errMsg = error?.message || '';

                    console.log('Disconnect reason:', statusCode, errMsg);

                    // Session expired / not authorized -> require manual /qr
                    if (statusCode === 401 || errMsg.includes('401') || errMsg.includes('Not authorized')) {
                        console.log('Session expired or unauthorized. Require manual /qr.');
                        try {
                            await bot.telegram.sendMessage(ADMIN_ID, '❌ Session expired or unauthorized. Send /qr to login again.');
                        } catch (e) {
                            console.log('Failed to notify admin about session expiry:', e);
                        }

                        deleteAuthFolder();
                        sock = null;
                        isConnecting = false;
                        isConnected = false;
                        manualQRRequested = false;
                        return;
                    }

                    // For other close reasons -> DO NOT auto reconnect
                    try {
                        await bot.telegram.sendMessage(ADMIN_ID, '🔌 WhatsApp disconnected. Send /qr to reconnect.');
                    } catch (e) {
                        console.log('Failed to notify admin about disconnect:', e);
                    }

                    isConnected = false;
                    isConnecting = false;
                    sock = null;
                    manualQRRequested = false;
                }
            } catch (outerErr) {
                console.log('Error in connection.update handler:', outerErr);
            }
        });

        // attach other event handlers if you want (messages etc.)
        // e.g., sock.ev.on('messages.upsert', m => console.log(m));

    } catch (err) {
        console.log('Error in connectWA:', err);
        isConnecting = false;
        isConnected = false;
        manualQRRequested = false;

        try {
            await bot.telegram.sendMessage(ADMIN_ID, `❌ Connection error: ${err.message}\nSend /qr to try again`);
        } catch (e) {
            console.log('Failed to notify admin about connection error:', e);
        }
    }
}

// Start bot commands and listeners
bot.start((ctx) => {
    const fromId = ctx.from?.id;
    if (fromId !== ADMIN_ID) {
        ctx.reply('❌ Unauthorized');
        return;
    }

    ctx.reply(
        '🤖 WhatsApp Checker Bot\n\nCommands:\n' +
        '/qr - Get QR code (manual)\n' +
        '/check - Start checking (requires connected)\n' +
        '/status - Check connection\n' +
        '/reset - Full reset'
    );
});

bot.command('qr', async (ctx) => {
    if (ctx.from?.id !== ADMIN_ID) return;

    try {
        await ctx.reply('🔄 Generating QR (manual)...');

        // Reset states
        if (connectionTimeout) {
            clearTimeout(connectionTimeout);
            connectionTimeout = null;
        }

        // End existing connection if any
        if (sock) {
            try { await sock.end(); } catch (e) {}
            sock = null;
        }

        // Mark manual request and connect
        manualQRRequested = true;
        isConnecting = false;
        await delay(500); // tiny delay
        connectWA();

    } catch (err) {
        console.log('Error in /qr handler:', err);
        ctx.reply('❌ Failed to generate QR. Check logs.');
    }
});

bot.command('reset', async (ctx) => {
    if (ctx.from?.id !== ADMIN_ID) return;

    await ctx.reply('♻️ Performing full reset...');

    // Reset everything
    isConnected = false;
    isConnecting = false;
    currentQR = null;
    manualQRRequested = false;

    if (connectionTimeout) {
        clearTimeout(connectionTimeout);
        connectionTimeout = null;
    }

    if (sock) {
        try { await sock.end(); } catch (e) {}
        sock = null;
    }

    deleteAuthFolder();

    await ctx.reply('✅ Reset complete. Send /qr to start fresh.');
});

bot.command('status', async (ctx) => {
    if (ctx.from?.id !== ADMIN_ID) return;

    try {
        if (isConnected && sock?.user) {
            const user = sock.user;
            ctx.reply(`✅ Connected\n📱 ${user?.id?.split(':')[0] || 'Unknown'}\n👤 ${user?.name || 'Not set'}`);
        } else if (isConnecting) {
            ctx.reply('🔄 Connecting...');
        } else if (currentQR && manualQRRequested) {
            ctx.reply('📱 QR Code is active. Scan within 60 seconds.');
        } else {
            ctx.reply('❌ Not connected. Send /qr to connect');
        }
    } catch (err) {
        console.log('Status command error:', err);
        ctx.reply('❌ Error retrieving status.');
    }
});

// check command shows usage
bot.command('check', (ctx) => {
    if (ctx.from?.id !== ADMIN_ID) return;

    if (isConnected && sock?.user) {
        ctx.reply('✅ Ready! Send:\n• Phone numbers (one per line)\n• OR upload a .txt file\n\nFormat: 2348123456789');
    } else {
        ctx.reply('❌ Not connected. Send /qr first');
    }
});

// Handler for numbers checking (document or text)
bot.on(['document', 'text'], async (ctx) => {
    if (ctx.from?.id !== ADMIN_ID) return;

    if (!isConnected || !sock?.user) {
        ctx.reply('❌ Not connected. Send /qr first');
        return;
    }

    let numbers = [];

    try {
        if (ctx.message.document) {
            // document sent
            const file = ctx.message.document;

            // optional: restrict size
            if (file.file_size > 1024 * 1024) {
                ctx.reply('❌ File too large (max 1MB)');
                return;
            }

            const link = await ctx.telegram.getFileLink(file.file_id);
            const res = await fetch(link.href || link);
            const text = await res.text();

            numbers = text.split(/[\n\r,;|]+/)
                .map(n => n.trim())
                .map(n => n.replace(/\D/g, ''))
                .map(n => {
                    if (n.startsWith('0') && n.length > 1) n = '234' + n.substring(1);
                    if (!n.startsWith('234') && n.length === 10) n = '234' + n;
                    return n;
                })
                .filter(n => n.length >= 10 && n.length <= 15 && n.startsWith('234'));

        } else if (ctx.message.text) {
            numbers = ctx.message.text.split(/[\n\r,;|]+/)
                .map(n => n.trim())
                .map(n => n.replace(/\D/g, ''))
                .map(n => {
                    if (n.startsWith('0') && n.length > 1) n = '234' + n.substring(1);
                    if (!n.startsWith('234') && n.length === 10) n = '234' + n;
                    return n;
                })
                .filter(n => n.length >= 10 && n.length <= 15 && n.startsWith('234'));
        }

        numbers = [...new Set(numbers)].slice(0, MAX_NUMBERS);

        if (!numbers.length) {
            ctx.reply('❌ No valid Nigerian numbers found');
            return;
        }

        const message = await ctx.reply(
            `🔍 Starting check...\n` +
            `📱 Numbers: ${numbers.length}\n` +
            `⏳ Delay: ${CHECK_DELAY/1000}s each\n` +
            `⏰ Estimated: ${Math.ceil((numbers.length * CHECK_DELAY) / 60000)} min`
        );

        const valid = [];
        let checked = 0;
        let errors = 0;
        let lastUpdate = 0;

        for (let i = 0; i < numbers.length; i++) {
            // verify connection each iteration
            if (!isConnected || !sock?.user) {
                await ctx.reply('❌ Connection lost during check. Send /qr to reconnect.');
                break;
            }

            try {
                const num = numbers[i];
                const jid = `${num}@s.whatsapp.net`;

                // use onWhatsApp
                const result = await sock.onWhatsApp(jid);

                if (result && result[0]?.exists) {
                    valid.push(num);
                }

                checked++;

                // update progress to telegram every 10 or 30s
                if (checked % 10 === 0 || Date.now() - lastUpdate > 30000) {
                    try {
                        await ctx.telegram.editMessageText(
                            ctx.chat.id,
                            message.message_id,
                            null,
                            `📊 ${checked}/${numbers.length} (${Math.round((checked/numbers.length)*100)}%)\n` +
                            `✅ Valid: ${valid.length}\n` +
                            `❌ Errors: ${errors}\n` +
                            `⏳ Left: ${Math.ceil(((numbers.length - checked) * CHECK_DELAY) / 60000)} min`
                        );
                        lastUpdate = Date.now();
                    } catch (e) {
                        // ignore edit errors
                    }
                }

                await delay(CHECK_DELAY);
            } catch (err) {
                errors++;
                console.log(`Error checking ${numbers[i]}:`, err?.message || err);

                if ((err?.message || '').toLowerCase().includes('socket') || (err?.message || '').toLowerCase().includes('not connected')) {
                    await ctx.reply('❌ WhatsApp connection error. Stopping.');
                    isConnected = false;
                    break;
                }
            }
        }

        // Send results
        if (valid.length > 0) {
            const outPath = path.join(__dirname, `valid_${Date.now()}.txt`);
            fs.writeFileSync(outPath, valid.join('\n'));
            await ctx.replyWithDocument(
                { source: outPath, filename: `Valid_${valid.length}.txt` },
                {
                    caption:
                        `✅ COMPLETE\n` +
                        `📊 Total: ${numbers.length}\n` +
                        `✅ Valid: ${valid.length}\n` +
                        `❌ Errors: ${errors}\n` +
                        `📈 ${((valid.length / Math.max(1, numbers.length - errors)) * 100).toFixed(1)}% success`
                }
            );
            fs.unlinkSync(outPath);
        } else {
            await ctx.reply(
                `✅ COMPLETE\n` +
                `📊 Checked: ${numbers.length}\n` +
                `✅ Valid: 0\n` +
                `❌ Errors: ${errors}`
            );
        }

    } catch (e) {
        console.log('Error in numbers handler:', e);
        ctx.reply('❌ Error processing numbers. Check logs.');
    }
});

// Start the Telegram bot only (do NOT auto-connect to WhatsApp)
async function startApp() {
    try {
        console.log('🚀 Starting Telegram control bot...');
        await bot.launch();
        console.log('✅ Telegram bot started');

        // Notify admin on startup
        try {
            await bot.telegram.sendMessage(ADMIN_ID, '🤖 WhatsApp Checker started\nSend /qr to connect');
        } catch (e) {
            console.log('Failed to send startup message to admin:', e);
        }

        // Keep process alive, signals handled below
    } catch (err) {
        console.log('❌ Failed to start:', err);
        process.exit(1);
    }
}

// Process signals
process.on('SIGINT', async () => {
    console.log('\nShutting down...');
    try {
        if (sock) {
            await sock.end();
        }
    } catch (e) {}
    try { await bot.stop(); } catch (e) {}
    process.exit(0);
});

process.on('uncaughtException', (err) => {
    console.log('Uncaught Exception:', err);
});

process.on('unhandledRejection', (err) => {
    console.log('Unhandled Rejection:', err);
});

startApp();
