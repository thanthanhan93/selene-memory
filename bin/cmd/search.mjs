// Command descriptor for `bank search`: loads the search feature on first use.
export default {
  needsBank: false,
  stdin: false,
  async run(/** @type {string[]} */ args) {
    try {
      const { searchMain } = await import('../feature/bank/search.mjs');
      return await searchMain(args);
    } catch (e) { console.error(`bank: search: ${/** @type {Error} */ (e).message}`); return 2; }
  },
};
