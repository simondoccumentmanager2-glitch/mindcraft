import 'ses';

// This sets up the secure environment
// We disable some of the taming to allow for more flexibility

// For configuration, see https://github.com/endojs/endo/blob/master/packages/ses/docs/lockdown.md

let lockeddown = false;
export function lockdown() {
  if (lockeddown) return;
  lockeddown = true;
  lockdown({
    // basic devex and quality of life improvements
    localeTaming: 'unsafe',
    consoleTaming: 'unsafe',
    errorTaming: 'unsafe',
    stackFiltering: 'verbose',
    // allow eval outside of created compartments
    // (mineflayer dep "protodef" uses eval)
    evalTaming: 'unsafeEval',
  });
}

export const makeCompartment = (endowments = {}) => {
  return new Compartment({
    // provide untamed Math, Date, etc
    Math,
    Date,
    // standard endowments
    ...endowments
  });
}

// A console for code and saved skills that writes to the bot's output, like log(bot, ...).
// Code run by !newAction had its console.log( calls turned into log(bot, (coder.js), but a skill
// saved from that code kept them, and neither had a console: live on 1 Dec at 12:23:47 the saved
// skill fixFenceGateFacing failed with "Cannot read properties of undefined (reading 'log')" at its
// first console.log, though the same code had worked as !newAction at 11:51.
export function outputConsole(write) {
  const text = x => {
    if (typeof x === 'string') return x;
    if (x instanceof Error) return String(x);
    try { const j = JSON.stringify(x); return j === undefined ? String(x) : j; } catch { return String(x); }
  };
  const out = (...args) => { try { write(args.map(text).join(' ')); } catch { /* output must not break the code */ } };
  return Object.freeze({ log: out, info: out, warn: out, error: out, debug: out });
}
