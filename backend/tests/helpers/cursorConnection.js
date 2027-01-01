/** A pool connection for readInBatches(): `query` answers the declared SELECT, and the cursor returns it as one batch. */
export function cursorConnection(query) {
  let batches = [];
  return {
    async query(sql, values) {
      const select = /^DECLARE batch_rows NO SCROLL CURSOR FOR ([\s\S]*)$/.exec(sql)?.[1];
      if (select) batches = [(await query(select, values)).rows];
      return { rows: sql.startsWith('FETCH') ? batches.shift() ?? [] : [] };
    },
    release() {},
  };
}
