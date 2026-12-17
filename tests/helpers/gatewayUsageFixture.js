// Minimal synthetic store to evaluate the Mongo stages used by all three route handlers.
// Unknown stages throw rather than silently passing the test.
function expr(node, row) {
  if (typeof node === 'string' && node.startsWith('$')) {
    return node.slice(1).split('.').reduce((value, key) => value?.[key], row);
  }
  if (!node || typeof node !== 'object' || node instanceof Date) return node;
  if (Array.isArray(node)) return node.map(item => expr(item, row));
  const pairs = Object.entries(node);
  const [op, args] = pairs[0] ?? [];
  if (op === '$literal') return args;
  if (op === '$switch') return expr(args.branches.find(item => expr(item.case, row))?.then ?? args.default, row);
  if (op === '$cond') return expr(expr(args[0], row) ? args[1] : args[2], row);
  if (op === '$dateToString') return expr(args.date, row).toISOString().slice(0, 10);
  if (op === '$type') {
    const value = expr(args, row);
    return value === undefined ? 'missing' : typeof value;
  }
  if (op === '$toLower') return expr(args, row).toLowerCase();
  if (op === '$not') return !expr(args[0], row);
  if (['$year', '$month', '$dayOfMonth', '$hour'].includes(op)) {
    const date = expr(args, row);
    if (op === '$year') return date.getUTCFullYear();
    if (op === '$month') return date.getUTCMonth() + 1;
    return op === '$hour' ? date.getUTCHours() : date.getUTCDate();
  }
  if (op === '$subtract') { const [left, right] = expr(args, row); return left - right; }
  if (op === '$isNumber') return typeof expr(args, row) === 'number';
  if (op === '$and') return args.every(item => expr(item, row));
  if (op === '$or') return args.some(item => expr(item, row));
  if (['$eq', '$ne', '$gte', '$gt', '$lt', '$lte', '$in', '$ifNull'].includes(op)) {
    const [left, right] = expr(args, row);
    return ({ $eq: () => left === right, $ne: () => left !== right, $gte: () => left >= right, $gt: () => left > right, $lt: () => left < right, $lte: () => left <= right,
      $in: () => right.includes(left), $ifNull: () => left ?? right })[op]();
  }
  if (op?.startsWith('$')) throw Error('Unsupported expression: ' + op);
  return Object.fromEntries(pairs.map(([key, value]) => [key, expr(value, row)]));
}

export function aggregate(input, pipeline) {
  return pipeline.reduce((rows, stage) => {
    const [op, spec] = Object.entries(stage)[0];
    if (op === '$match') return rows.filter(row => Object.entries(spec).every(([key, condition]) =>
      key === '$expr' ? expr(condition, row) : condition !== null && typeof condition === 'object' ? (!condition.$gte || row[key] >= condition.$gte) &&
        (!condition.$lt || row[key] < condition.$lt) &&
        (!Object.hasOwn(condition, '$type') || typeof row[key] === condition.$type) &&
        (!Object.hasOwn(condition, '$ne') || row[key] !== condition.$ne) &&
        (!Object.hasOwn(condition, '$exists') || Object.hasOwn(row, key) === condition.$exists) : row[key] === condition));
    if (op === '$set') return rows.map(row => ({ ...row, ...expr(spec, row) }));
    if (op === '$sort') return rows.slice().sort((a, b) => {
      for (const [field, direction] of Object.entries(spec)) {
        const left = expr('$' + field, a);
        const right = expr('$' + field, b);
        if (left < right) return -direction;
        if (left > right) return direction;
      }
      return 0;
    });
    if (op === '$count') return rows.length ? [{ [spec]: rows.length }] : [];
    if (op === '$limit') return rows.slice(0, spec);
    if (op === '$facet') return [Object.fromEntries(Object.entries(spec).map(([key, steps]) => [key, aggregate(rows, steps)]))];
    if (op !== '$group') throw Error('Unsupported stage: ' + op);
    const groups = new Map();
    for (const row of rows) {
      const id = expr(spec._id, row);
      const key = JSON.stringify(id);
      if (!groups.has(key)) groups.set(key, { id, matches: [] });
      groups.get(key).matches.push(row);
    }
    return [...groups.values()].map(({ id, matches }) => Object.fromEntries([
      ['_id', id],
      ...Object.entries(spec).filter(([key]) => key !== '_id').map(([key, value]) => {
        const [acc, operand] = Object.entries(value)[0];
        const all = matches.map(row => expr(operand, row));
        const numbers = all.filter(value => typeof value === 'number');
        const fn = { $first: () => all[0], $max: () => all.reduce((best, entry) => entry > best ? entry : best),
          $sum: () => all.reduce((sum, entry) => sum + entry, 0),
          $avg: () => numbers.length ? numbers.reduce((sum, entry) => sum + entry, 0) / numbers.length : null,
          $addToSet: () => [...new Set(all)] }[acc];
        if (!fn) throw Error('Unsupported accumulator: ' + acc);
        return [key, fn()];
      }),
    ]));
  }, input);
}
