(() => {
  const B = /** @type {import('../protocol.ts').BankUi} */ (/** @type {any} */ (window).Bank);

  /**
   * @param {string} key
   * @param {Record<string, any>} defaults
   */
  B.stateStore = (key, defaults) => {
    let data = { ...defaults };
    let timer = 0;

    const load = async () => {
      const st = B.bridge && B.bridge.storage;
      if (!st) return data;
      try {
        const raw = await st.get(key);
        if (raw && typeof raw === 'object') data = { ...defaults, ...raw };
      } catch {}
      return data;
    };

    const flush = () => {
      clearTimeout(timer);
      timer = 0;
      const st = B.bridge && B.bridge.storage;
      if (!st) return Promise.resolve();
      return st.set(key, data).catch(() => {});
    };

    /** @param {Record<string, any>} patch @param {boolean} [debounce] */
    const save = (patch, debounce = false) => {
      data = { ...data, ...patch };
      if (!debounce) return flush();
      clearTimeout(timer);
      timer = window.setTimeout(() => { flush(); }, 180);
      return Promise.resolve();
    };

    return {
      get: () => data,
      load,
      save,
      flush,
    };
  };
})();
