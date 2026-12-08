/**
 * Backward-compatible opt-in server-side pagination helpers for the Inventory module.
 * - When `page` or `limit` is provided in query params, returns `{ items, pagination: { total, page, limit, totalPages } }`.
 * - When omitted (dropdown lookups, internal calls), returns the plain array unchanged.
 */
const parseOptInPagination = (query = {}) => {
  const hasPage = query.page !== undefined && query.page !== null && String(query.page).trim() !== '';
  const hasLimit = query.limit !== undefined && query.limit !== null && String(query.limit).trim() !== '';

  if (!hasPage && !hasLimit) {
    return { enabled: false, page: 1, limit: null, offset: 0 };
  }

  const parsedPage = parseInt(query.page, 10);
  const parsedLimit = parseInt(query.limit, 10);

  const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(100, parsedLimit) : 10;
  const offset = (page - 1) * limit;

  return { enabled: true, page, limit, offset };
};

const formatPaginatedResult = (items, total, { page, limit }) => {
  const safeTotal = Math.max(0, Number(total) || 0);
  const safeLimit = Math.max(1, Number(limit) || 10);
  return {
    items: Array.isArray(items) ? items : [],
    pagination: {
      total: safeTotal,
      page: Math.max(1, Number(page) || 1),
      limit: safeLimit,
      totalPages: Math.max(1, Math.ceil(safeTotal / safeLimit)),
    },
  };
};

module.exports = {
  parseOptInPagination,
  formatPaginatedResult,
};
