// Which orders can be owed a sale payment, shared by every "unsettled / outstanding" figure.
// Marketplaces that send no status (NULL) stay counted: their delivery cannot be proven either way.
export const RETURNED_STATUSES_SQL = `('Cancelled', 'RTO', 'Customer Return', 'Courier Return', 'Return', 'Refunded', 'Returned', 'Return Initiated', 'Return Orders')`;

// Myntra SH (shipped) and PK (packed) are not delivered; a Meesho Lost or Disposed parcel is a claim, not a sale.
const NOT_PAYABLE_STATUSES_SQL = RETURNED_STATUSES_SQL.replace(')', `, 'SH', 'PK', 'Lost', 'Disposed')`);

export const payableStatusSql = (o = 'o') => `COALESCE(${o}.orders_status, '') NOT IN ${NOT_PAYABLE_STATUSES_SQL}`;

/** Today's business date; CURRENT_DATE is the database server's (UTC) day. */
export const IST_TODAY_SQL = `(NOW() AT TIME ZONE 'Asia/Kolkata')::date`;
