/**
 * Recalculate attendance for one calendar month on the DB pointed at by DATABASE_URL.
 *
 * Usage (from backend/):
 *   npx ts-node -r tsconfig-paths/register --transpile-only scripts/recalculate-attendance-month.ts --month=11 --year=2026
 */
import 'reflect-metadata';
import { join } from 'path';
import { register } from 'tsconfig-paths';
import { PrismaClient } from '@prisma/client';

register({
  baseUrl: join(__dirname, '..'),
  paths: { '@/*': ['src/*'] },
});

function argValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

async function main(): Promise<void> {
  const month = Number(argValue('month') ?? process.env.MONTH);
  const year = Number(argValue('year') ?? process.env.YEAR);
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error('Pass --month=1..12');
  }
  if (!Number.isInteger(year) || year < 2000) {
    throw new Error('Pass --year=YYYY');
  }

  const prisma = new PrismaClient();
  try {
    const before = await prisma.attendanceRecord.findMany({
      where: { month, year },
      select: {
        id: true,
        companyId: true,
        employeeId: true,
        absentDays: true,
        paidDays: true,
        flaggedDays: true,
        firstTierPendingDays: true,
      },
      orderBy: { employeeId: 'asc' },
    });

    if (before.length === 0) {
      console.log(`No attendance records for ${year}-${String(month).padStart(2, '0')}.`);
      return;
    }

    const companyIds = [...new Set(before.map((r) => r.companyId))];
    console.log(
      `Found ${before.length} record(s) in ${companyIds.length} company(ies) for ${year}-${String(month).padStart(2, '0')}.`,
    );

    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../src/app.module');
    const { AttendanceService } = await import(
      '../src/modules/attendance/application/services/attendance.service'
    );

    const app = await NestFactory.createApplicationContext(AppModule, {
      logger: ['error', 'warn'],
    });
    try {
      const attendance = app.get(AttendanceService);
      for (const companyId of companyIds) {
        console.log(`Recalculating company ${companyId}…`);
        await attendance.recalculateCompanyAttendanceMonth(
          companyId,
          month,
          year,
        );
      }
    } finally {
      await app.close();
    }

    const afterRows = await prisma.attendanceRecord.findMany({
      where: { month, year },
      select: {
        id: true,
        absentDays: true,
        paidDays: true,
        flaggedDays: true,
        firstTierPendingDays: true,
      },
    });
    const afterMap = new Map(afterRows.map((r) => [r.id, r]));

    let changed = 0;
    const samples: string[] = [];
    for (const row of before) {
      const next = afterMap.get(row.id);
      if (!next) continue;
      const deltas = {
        absent: Number(next.absentDays) - Number(row.absentDays),
        paid: Number(next.paidDays) - Number(row.paidDays),
        flagged: Number(next.flaggedDays) - Number(row.flaggedDays),
        firstTier:
          Number(next.firstTierPendingDays ?? 0) -
          Number(row.firstTierPendingDays ?? 0),
      };
      if (
        deltas.absent !== 0 ||
        deltas.paid !== 0 ||
        deltas.flagged !== 0 ||
        deltas.firstTier !== 0
      ) {
        changed += 1;
        if (samples.length < 8) {
          samples.push(
            `${row.id}: absentΔ=${deltas.absent} paidΔ=${deltas.paid} flaggedΔ=${deltas.flagged} firstTierΔ=${deltas.firstTier}`,
          );
        }
      }
    }

    console.log(`Done. ${changed} of ${before.length} record(s) changed.`);
    for (const sample of samples) {
      console.log(`  ${sample}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
