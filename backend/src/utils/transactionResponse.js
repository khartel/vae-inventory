/** Cost snapshots follow the same per-business visibility rule as catalog costs. */
const canViewCostPrice = (businessRole) => ["SUPERADMIN", "ADMIN"].includes(businessRole);

const stripItemCostPrice = ({ costPrice, ...item }) => item;

/** Never expose internal idempotency payload hashes in any API response. */
const stripTransactionInternalFields = ({ requestHash, ...transaction }) => transaction;

/** Default to hiding costs, including when a service is called without options. */
const withTransactionCostVisibility = (transaction, { includeCostPrice = false } = {}) => {
  const clean = stripTransactionInternalFields(transaction);
  if (includeCostPrice) return clean;
  return { ...clean, items: clean.items.map(stripItemCostPrice) };
};

module.exports = {
  canViewCostPrice,
  stripItemCostPrice,
  stripTransactionInternalFields,
  withTransactionCostVisibility,
};
