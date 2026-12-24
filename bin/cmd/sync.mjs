export default {
  needsBank: false,
  stdin: false,
  async run(/** @type {string[]} */ args) {
    const [sub, ...rest] = args, a = [sub, ...rest], mi = a.indexOf('--msg');
    if (mi >= 0 && !a[mi + 1]) { console.error('bank sync: cannot read --msg file: missing path'); return 1; }
    // @ts-ignore feature module is added by a later change
    const { syncBank, syncInBackground } = await import('../feature/bank/sync.mjs');
    if (a.includes('--bg')) {
      await syncInBackground(mi >= 0 ? a[mi + 1] : '');
      return 0;
    } else return (await syncBank(mi >= 0 ? a[mi + 1] : '')).code;
  },
};
