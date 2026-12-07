// In-memory otp_login_guards that follows the SQL in otp-attempts.service.ts. Other raw SQL goes to whatever
// $queryRaw/$executeRaw the test installed before. Days are 'YYYY-MM-DD' strings.
export function installOtpGuardFixture(prisma, rows = new Map()) {
  const baseQuery = prisma.$queryRaw, baseExecute = prisma.$executeRaw;
  prisma.$queryRaw = async (strings, ...values) => {
    const sql = strings.join('?');
    if (!sql.includes('otp_login_guards')) return baseQuery.call(prisma, strings, ...values);
    if (sql.trim().startsWith('DELETE')) { const row = rows.get(values[0]); rows.delete(values[0]); return row ? [{ ...row }] : []; }
    if (sql.includes('INSERT INTO otp_login_guards')) {
      const [contact, day, lock, daily] = values, row = rows.get(contact);
      if (!row) { const created = { day, day_failures: 1, consecutive_failures: 1, locked_at: null, last_failed_at: null }; rows.set(contact, created); return [{ ...created }]; }
      if (!(row.consecutive_failures < lock && (row.day !== day || row.day_failures < daily))) return [];
      row.day_failures = row.day === day ? row.day_failures + 1 : 1; row.day = day; row.consecutive_failures += 1;
      return [{ ...row }];
    }
    if (sql.includes('ORDER BY')) {
      const [lock, day, daily, search] = values;
      return [...rows].filter(([, row]) => row.consecutive_failures >= lock || (row.day === day && row.day_failures >= daily) || (search && row.consecutive_failures > 0))
        .filter(([contact]) => !search || contact.includes(search))
        .sort(([, a], [, b]) => Number(b.consecutive_failures >= lock) - Number(a.consecutive_failures >= lock))
        .map(([contact, row]) => ({ contact, ...row }));
    }
    const row = rows.get(values[0]);
    return row ? [{ ...row }] : [];
  };
  prisma.$executeRaw = async (strings, ...values) => {
    const sql = strings.join('?').trim();
    if (!sql.includes('otp_login_guards')) return baseExecute.call(prisma, strings, ...values);
    if (sql.includes('last_failed_at = now()')) {
      const [lock, contact] = values, row = rows.get(contact);
      if (!row) return 0;
      row.last_failed_at = new Date(); if (row.consecutive_failures >= lock) row.locked_at ??= new Date();
      return 1;
    }
    const [day, correct, contact] = values, row = rows.get(contact);
    if (!row) return 0;
    if (row.day === day) row.day_failures = Math.max(row.day_failures - 1, 0);
    row.consecutive_failures = correct ? 0 : Math.max(row.consecutive_failures - 1, 0);
    return 1;
  };
  return rows;
}
