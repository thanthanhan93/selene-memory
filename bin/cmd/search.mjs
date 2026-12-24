export default {
  needsBank: false,
  stdin: false,
  async run(/** @type {string[]} */ args) {
    try {
      // @ts-ignore feature module is added by a later change
      const { searchMain } = await import('../feature/bank/search.mjs');
      return await searchMain(args);
    } catch (e) { console.error(`bank: search: ${/** @type {Error} */ (e).message}`); return 2; }
  },
};
