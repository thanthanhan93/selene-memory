export default {
  needsBank: 1,
  stdin: false,
  async run() {
    // @ts-ignore feature module is added by a later change
    const { checkWithFixtures } = await import('../feature/bank/check.mjs');
    return checkWithFixtures();
  },
};
