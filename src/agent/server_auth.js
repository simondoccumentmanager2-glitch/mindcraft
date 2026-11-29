import { getKey, hasKey } from '../utils/keys.js';

// Logs the bot in on servers that use a login plugin such as AuthMeReloaded (needed when the
// server runs in offline mode). The password comes from keys.json or the environment variable
// MINECRAFT_LOGIN_PASSWORD. It is only sent as a /login or /register command, and only after the
// server asks for one; it is not put in the AI's prompt, the chat history, or the logs.
//
// AuthMe's default English messages (authme-core/src/main/resources/messages/messages_en.yml,
// the same in release 6.0.1):
//   "Please, login with the command: /login <password>"
//   "Please, register to the server with the command: /register <password> <ConfirmPassword>"
//   "Successful login!" / "Successfully registered!" / "You're already logged in!"
//   and after a wrong password it kicks the player with "Wrong password!".
// Only messages from the server itself are read, never player chat, and each must start with
// these words, so another player cannot start a login or fake a successful one by typing them.
const LOGIN_PROMPT = /^please\b.*\/login <password>/i;
const REGISTER_PROMPT = /^please\b.*\/register <password>/i;
const SUCCESS = /^(successful login|successfully registered|you're already logged in)/i;
const MAX_ATTEMPTS = 3; // per connection; AuthMe kicks on a wrong password by default

// sendCommand sends one command to the server without the chat filter that stops everything
// else the bot sends from running as a command (see agent.js).
export function setupServerAuth(bot, sendCommand = (command) => bot.chat(command)) {
    // bot.waitForServerLogin(ms) resolves true once the server confirms the login, or false after
    // ms milliseconds without one. With no password set there is no login to wait for.
    let confirmLogin;
    const confirmed = new Promise((resolve) => { confirmLogin = resolve; });
    bot.waitForServerLogin = (timeout_ms) => new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), timeout_ms);
        confirmed.then(() => { clearTimeout(timer); resolve(true); });
    });

    if (!hasKey('MINECRAFT_LOGIN_PASSWORD')) { confirmLogin(); return; }
    const password = getKey('MINECRAFT_LOGIN_PASSWORD');
    if (/\s/.test(password)) {
        console.warn('[auth] MINECRAFT_LOGIN_PASSWORD must not contain spaces; not logging in.');
        confirmLogin();
        return;
    }
    if (!/^[!-~]{5,30}$/.test(password)) {
        // AuthMe's defaults: 5 to 30 characters, printable ASCII only (no spaces or accents)
        console.warn('[auth] MINECRAFT_LOGIN_PASSWORD is outside AuthMe\'s default rules (5 to 30 characters, letters, digits and symbols); /register may be refused.');
    }

    // AuthMe kicks a player who sends a wrong password. Reconnecting cannot fix that, and retrying
    // every few minutes would get the bot kicked forever, so the bot stops until it is restarted.
    // (This listener is added before Mindcraft's own, which would restart the bot.)
    bot.once('kicked', (reason) => {
        const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
        if (/wrong password/i.test(text)) {
            console.error('[auth] The server rejected MINECRAFT_LOGIN_PASSWORD (wrong password). The bot will not reconnect until it is restarted: fix the password first.');
            process.exit(0);
        }
    });

    let authenticated = false;
    let loginAttempts = 0;
    let registerAttempts = 0;

    const sendLogin = () => {
        if (authenticated || loginAttempts >= MAX_ATTEMPTS) return;
        loginAttempts++;
        console.log(`[auth] The server asked this bot to log in; sending /login (attempt ${loginAttempts} of ${MAX_ATTEMPTS}).`);
        sendCommand(`/login ${password}`);
    };

    const sendRegister = () => {
        if (authenticated || registerAttempts >= MAX_ATTEMPTS) return;
        registerAttempts++;
        console.log(`[auth] The server asked this bot to register; sending /register (attempt ${registerAttempts} of ${MAX_ATTEMPTS}).`);
        sendCommand(`/register ${password} ${password}`);
    };

    bot.on('messagestr', (message, position) => {
        if (authenticated || position !== 'system') return; // player chat arrives as 'chat'
        const text = message.replace(/\u00a7./g, '').trim(); // drop any colour codes
        if (SUCCESS.test(text)) {
            authenticated = true;
            console.log('[auth] Logged in to the server.');
            confirmLogin();
        } else if (REGISTER_PROMPT.test(text)) {
            setTimeout(sendRegister, 500);
        } else if (LOGIN_PROMPT.test(text)) {
            setTimeout(sendLogin, 500);
        }
    });
}
