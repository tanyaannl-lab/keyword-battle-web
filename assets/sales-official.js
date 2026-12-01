(function (root) {
  'use strict';
  const ASIN = /^[A-Z0-9]{10}$/;
  const startDate = '2026-09-14';
  const shift = (date, offset) => new Date(Date.parse(date + 'T00:00:00Z') + offset * 86400000).toISOString().slice(0, 10);
  const validCount = value => Number.isSafeInteger(value) && value >= 0;
  const groupKey = (asin, type) => (type === 'parent' ? 'parent:' : 'child:') + asin;
  const amount = cents => (BigInt(cents) / 100n).toString() + '.' + (BigInt(cents) % 100n).toString().padStart(2, '0');
  

  function validate(day, first, last) {
    if (!day || typeof day.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.date) ||
        day.date < first || day.date > last || !day.generated_at || !Number.isFinite(Date.parse(day.generated_at)) ||
        !validCount(day.totals?.sales_cents) || !validCount(day.totals?.units) || !Array.isArray(day.rows))
      throw new Error('业务日报日期、金额或件数不完整。');
    const seen = new Set();
    for (const row of day.rows) {
      if (!Array.isArray(row) || row.length !== 4 || !ASIN.test(row[0]) || seen.has(row[0]) ||
          (row[1] !== null && !ASIN.test(row[1])) || !validCount(row[2]) || !validCount(row[3]))
        throw new Error('业务日报的子 ASIN 明细不完整。');
      seen.add(row[0]);
    }
  }

  function rawOrder(row) {
    if (!Object.hasOwn(row, 'order_gross_sales_amount')) return row;
    const {order_gross_sales_amount, discounted_rows, discount_unknown_rows, discount_unverified, ...raw} = row;
    return {...raw, sales_amount:order_gross_sales_amount};
  }

  function usdCents(value) {
    const match = /^(\d+)(?:\.(\d{1,2})0*)?$/.exec(String(value));
    return match ? BigInt(match[1]) * 100n + BigInt((match[2] || '').padEnd(2, '0')) : null;
  }

  function todayDiscounts(base, date, summary, children, parents, datedParents) {
    const feed = base.today_applied_discount;
    if (!summary || feed?.date !== date || !Array.isArray(feed.rows) || !feed.generated_at ||
        root.KBSalesModel.pacificDate(feed.generated_at) !== date || feed.rows.length !== children.length) return null;

    const matches = new Map();
    const perChild = new Map(), perGroup = new Map();
    const empty = () => ({gross:0n, net:0n, priced:false, units:0, discounted:0, unknown:0});
    const total = empty();
    function merge(target, part) {
      target.gross += part.gross;
      target.net += part.net;
      target.priced ||= part.priced;
      target.units += part.units;
      target.discounted += part.discounted;
      target.unknown += part.unknown;
    }
    function match(row, part) {
      if (row.currency !== 'USD' || row.units == null || row.units === '' ||
          !validCount(Number(row.units)) || Number(row.units) !== part.units) return false;
      const raw = row.sales_amount;
      if (usdCents(raw) !== part.gross &&
          !(raw == null && !part.priced && Number(row.missing_price_rows) > 0)) return false;
      // A null source subtotal can coexist with the order publisher's SUM of
      // zero for entirely unpriced lines. Keep the original missing-price flag.
      if (!part.priced && part.units > 0 && !(Number(row.missing_price_rows) > 0)) return false;
      matches.set(row, part);
      return true;
    }
    for (const entry of feed.rows) {
      if (!Array.isArray(entry) || entry.length !== 6) return null;
      const [asin, gross, net, discounted, unknown, units] = entry;
      if (!ASIN.test(asin) || perChild.has(asin) || ![units, discounted, unknown].every(validCount) ||
          discounted > units || (gross === null) !== (net === null) ||
          (gross !== null && (!validCount(gross) || !validCount(net) || net > gross)) ||
          (discounted > 0) !== (gross !== null && net < gross)) return null;
      perChild.set(asin, {gross:BigInt(gross ?? 0), net:BigInt(net ?? 0),
        priced:gross !== null, units, discounted, unknown});
    }
    for (const row of children) {
      const part = perChild.get(row.asin);
      if (!part || !match(row, part)) return null;
      perChild.delete(row.asin);
      merge(total, part);
      const parent = datedParents[row.asin];
      const key = groupKey(parent || row.asin, parent && parent !== row.asin ? 'parent' : 'child');
      if (!perGroup.has(key)) perGroup.set(key, empty());
      merge(perGroup.get(key), part);
    }
    if (perChild.size || !match(summary, total)) return null;
    if (base.parent_asin_available || parents.length) {
      for (const row of parents) {
        const key = groupKey(row.asin, row.group_type);
        const part = perGroup.get(key);
        if (!part || !match(row, part)) return null;
        perGroup.delete(key);
      }
      if (perGroup.size) return null;
    }
    return matches;
  }

  function orderRow(row, today, discounts) {
    const basis = row.date === today ? 'orders' : row.date < startDate ? 'legacy' : 'pending';
    if (basis !== 'orders') return {...row, sales_basis:basis};
    const gross = row.sales_amount;
    const match = discounts?.get(row);
    return {...row, sales_basis:basis, order_gross_sales_amount:gross,
      sales_amount:match?.priced ? amount(match.net) : gross, discounted_rows:match?.discounted ?? 0,
      discount_unknown_rows:match?.unknown ?? null, discount_unverified:!match};
  }

  function byDate(rows) {
    const result = new Map();
    for (const row of rows || []) {
      if (!result.has(row.date)) result.set(row.date, []);
      result.get(row.date).push(row);
    }
    return result;
  }
  function fields(units, cents) {
    return {units, sales_amount:amount(cents), currency:'USD', estimated_rows:0, missing_price_rows:0,
      legacy_unknown_price_rows:0, estimated_sales_amount:'0.00', sales_basis:'official'};
  }

  function apply(snapshot, reports, today, isRange) {
    const model = root.KBSalesModel;
    if (!model.reportTimezoneMatches(snapshot)) return snapshot;
    const base = snapshot.payload;
    const period = base.period;
    const rawSummaries = new Map((base.sales_daily_summaries || []).map(row => [row.date,rawOrder(row)]));
    const rawChildren = byDate((base.daily_rows || []).map(rawOrder));
    const rawParents = byDate((base.parent_daily_rows || []).map(rawOrder));
    const oldParents = {};
    const membership = new Map();
    function member(parent, child) {
      if (parent && parent !== child) {
        if (!membership.has(parent)) membership.set(parent, new Set());
        membership.get(parent).add(child);
      }
    }
    for (const [parent, children] of Object.entries(base.parent_child_asins || {})) {
      for (const child of children) {
        if (Object.hasOwn(oldParents, child) && oldParents[child] !== parent) oldParents[child] = null;
        else oldParents[child] = parent;
        member(parent, child);
      }
    }

    const summaries = [], children = [], parents = [];
    const saleParentsByDate = {...base.sale_parent_by_date};
    const published = new Map(reports.map(day => [day.date,day]));
    const dayBasis = {}, nativeOrderDays = {}, soldChildren = new Set(), soldGroups = new Set();
    const counts = {official:0,orders:0,pending:0,legacy:0,unavailable:0};
    let lastOfficial = null;
    let unmatchedTotalsDays = 0;
    for (let date = period.start_date; date <= period.end_date; date = shift(date, 1)) {
      const native = rawSummaries.get(date);
      const report = date < today ? published.get(date) : null;
      const childRows = rawChildren.get(date) || [], parentRows = rawParents.get(date) || [];
      nativeOrderDays[date] = native?.orders_count != null;
      if (!report) {
        if (childRows.length && !Object.hasOwn(saleParentsByDate,date)) {
          saleParentsByDate[date] = Object.fromEntries(childRows.map(row =>
            [row.asin,Object.hasOwn(row,'parent_asin') ? row.parent_asin : oldParents[row.asin] || null]));
        }
        const datedParents = saleParentsByDate[date] || {};
        const discounts = date === today && todayDiscounts(base,date,native,childRows,parentRows,datedParents);
        const summary = native && orderRow(native, today, discounts);
        if (summary) summaries.push(summary);
        for (const row of childRows) {
          children.push(orderRow(row, today, discounts));
          if (datedParents[row.asin]) member(datedParents[row.asin],row.asin);
          if (Number(row.units) > 0) soldChildren.add(row.asin);
        }
        for (const row of parentRows) {
          parents.push(orderRow(row, today, discounts));
          if (Number(row.units) > 0) soldGroups.add(groupKey(row.asin,row.group_type));
        }
        dayBasis[date] = summary?.sales_basis || 'unavailable';
        counts[dayBasis[date]]++;
        continue;
      }
      dayBasis[date] = 'official';
      counts.official++;
      if (!lastOfficial || report.generated_at > lastOfficial) lastOfficial=report.generated_at;
      const nativeByAsin = new Map(childRows.map(row=>[row.asin,row]));
      const old = new Map(nativeByAsin);
      const existingGroups = new Map(parentRows.map(row=>[groupKey(row.asin,row.group_type),row]));
      const previousMapping = base.sale_parent_by_date?.[date] || oldParents;
      const groups = new Map(), changedGroups = new Set(), datedParents = {};
      let sold = 0;
      function addChild(asin, parent, units, cents) {
        const original = old.get(asin);
        old.delete(asin);
        parent = parent === asin ? null : parent;
        datedParents[asin] = parent;
        if (parent) {
          member(parent,asin);
        }
        const child = {...original, ...fields(units,cents), date, asin, parent_asin:parent,
          orders_count:nativeOrderDays[date] ? (original ? original.orders_count ?? null : 0) : null};
        children.push(child);
        const key = groupKey(parent || asin, parent ? 'parent' : 'child');
        if (units > 0) { sold++; soldChildren.add(asin); soldGroups.add(key); }
        if (original?.orders_count > 0) {
          const was = original.parent_asin || previousMapping[asin] || null;
          if (was !== parent) {
            changedGroups.add(groupKey(was || asin, was ? 'parent' : 'child'));
            changedGroups.add(key);
          }
        }
        if (!groups.has(key)) groups.set(key, {asin:parent || asin, parent, image:asin, units:0, cents:0, n:0});
        const group = groups.get(key);
        group.units += units;
        group.cents += cents;
        group.n++;
        if (!validCount(group.cents) || !validCount(group.units)) throw new Error('父 ASIN 汇总超出金额或件数范围。');
      }
      let detailUnits = 0n, detailCents = 0n;
      for (const [asin,parent,units,cents] of report.rows) {
        detailUnits += BigInt(units);
        detailCents += BigInt(cents);
        addChild(asin,parent,units,cents);
      }
      if (detailUnits !== BigInt(report.totals.units) || detailCents !== BigInt(report.totals.sales_cents)) unmatchedTotalsDays++;
      // The authoritative complete report gives zero sales/units for absent
      // order ASINs. Preserve the separate order metric on those rows.
      for (const [asin,row] of old) addChild(asin,row.parent_asin || previousMapping[asin] || null,0,0);
      let soldParentCount = 0;
      for (const [key,g] of groups) {
        if (g.units > 0) soldParentCount++;
        const prior = existingGroups.get(key);
        const orderCount = !nativeOrderDays[date] || changedGroups.has(key) ? null :
          g.parent ? prior ? prior.orders_count ?? null :
            (base.parent_asin_available && parentRows.length ? 0 : null) :
            (nativeByAsin.get(g.asin)?.orders_count ?? 0);
        parents.push({...prior, ...fields(g.units,g.cents), date, asin:g.asin, parent_asin:g.parent,
          group_type:g.parent ? 'parent' : 'child', child_asins_count:g.parent ? g.n : null,
          image_asin:prior?.image_asin || g.image, orders_count:orderCount});
      }
      saleParentsByDate[date] = datedParents;
      summaries.push({...native, ...fields(report.totals.units,report.totals.sales_cents), date,
        orders_count:native?.orders_count ?? null, child_asins_count:sold, parent_asins_count:soldParentCount,
        official_generated_at:report.generated_at});
    }
    const hasParent = base.parent_asin_available === true || reports.length > 0;
    const payload = {...base, sales_daily_summaries:summaries, daily_rows:children, parent_daily_rows:parents,
      parent_children_available:hasParent, parent_asin_available:hasParent, sale_parent_by_date:saleParentsByDate,
      parent_child_asins:Object.fromEntries([...membership].map(([key,values])=>[key,[...values].sort()])),
      official_basis_counts:counts, sales_basis_by_date:dayBasis, native_order_dates:nativeOrderDays,
      latest_official_report_at:lastOfficial, official_totals_difference_days:unmatchedTotalsDays};
    if (isRange) {
      const dates = summaries.map(row=>row.date);
      const summary = model.sumSummaries(summaries);
      if (summary) Object.assign(summary, {child_asins_count:soldChildren.size,parent_asins_count:hasParent ? soldGroups.size : null});
      payload.range_summary = summary;
      payload.range_coverage = {days_with_records:dates.length,recorded_start_date:dates[0] || null,
        recorded_end_date:dates.at(-1) || null,recorded_dates:dates};
    }
    return {...snapshot, payload};
  }
  root.KBSalesOfficial = {apply, validate, startDate};
})(typeof window === 'undefined' ? globalThis : window);
